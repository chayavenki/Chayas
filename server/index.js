import "dotenv/config";
import { createServer } from "node:http";
import { createHash, createHmac, createCipheriv, createDecipheriv, randomBytes, randomInt, randomUUID, scrypt, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";
import { createReadStream } from "node:fs";
import { access } from "node:fs/promises";
import { extname, resolve, sep } from "node:path";
import { gunzipSync } from "node:zlib";
import protobuf from "protobufjs";
import WebSocket, { WebSocketServer } from "ws";
import { createMarketStreamManager } from "./marketStreams.js";
import { applicationDefault, getApps, initializeApp } from "firebase-admin/app";
import { getAuth } from "firebase-admin/auth";
import { FieldValue, getFirestore } from "firebase-admin/firestore";
import {
  ADMIN_EMAIL,
  ADMIN_PHONE,
  hasConfiguredPin,
  indiaDateKey,
  isAdminIdentity,
  isFourDigitLoginCode,
  nextIndiaMidnight,
  normalizePhoneNumber,
  sessionExpiry,
} from "./authPolicy.js";

const port = Number(process.env.PORT ?? 8787);
const production = process.env.NODE_ENV === "production";
const distRoot = resolve(process.cwd(), "dist");
const masterUrl = "https://assets.upstox.com/market-quote/instruments/exchange/complete.json.gz";
const tokenCookie = "pulseoptimus_upstox";
const appCookie = "pulseoptimus_app";
const tokenLifetimeSeconds = 12 * 60 * 60;
const scryptAsync = promisify(scrypt);
const masterCacheMs = 24 * 60 * 60 * 1000;
const oauthStateCookie = "pulseoptimus_oauth_state";
let instrumentsCache = null;
let instrumentsCacheTime = 0;
const profileCache = new Map();
const marketClients = new Set();
const loginAttempts = new Map();
const registrationAttempts = new Map();

function checkRegistrationThrottle(request, response) {
  const ip = clientIp(request), now = Date.now(), previous = registrationAttempts.get(ip);
  const current = previous && now - previous.windowStarted < 60 * 60 * 1000
    ? previous : { windowStarted: now, count: 0 };
  if (current.count >= 5) {
    sendJson(response, 429, { error: "Too many registration attempts. Try again in one hour." });
    return false;
  }
  current.count += 1;
  registrationAttempts.set(ip, current);
  return true;
}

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
    version: 3,
    uid,
    email: identity.email,
    displayName: identity.displayName,
    role: identity.role,
    phoneNumber: identity.phoneNumber,
    pinConfigured: identity.pinConfigured === true,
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
    if (session.version !== 3
      || typeof session.uid !== "string" || !session.uid
      || !["admin", "user"].includes(session.role)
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
  return getApps().find((app) => app.name === "chayas")
    ?? initializeApp({
      credential: applicationDefault(),
      projectId: process.env.FIREBASE_PROJECT_ID,
      ...(process.env.FIREBASE_SERVICE_ACCOUNT_ID
        ? { serviceAccountId: process.env.FIREBASE_SERVICE_ACCOUNT_ID }
        : {}),
    }, "chayas");
}

function firebaseAuth() {
  return getAuth(firebaseAdminApp());
}

function firestore() {
  return getFirestore(firebaseAdminApp());
}

function authFailure(status, message) {
  const error = new Error(message);
  error.status = status;
  return error;
}

function accessRef(uid) {
  return firestore().collection("appUsers").doc(uid);
}

async function getApprovedAccess(decoded) {
  if (isAdminIdentity(decoded)) {
    const ref = accessRef(decoded.uid);
    const previous = await ref.get();
    const current = previous.exists ? previous.data() : {};
    const email = typeof decoded.email === "string" ? decoded.email : null;
    const phoneNumber = typeof decoded.phone_number === "string" ? decoded.phone_number : null;
    await ref.set({
      uid: decoded.uid,
      name: current.name ?? decoded.name ?? "Administrator",
      email: email ?? current.email ?? null,
      emailLower: email?.toLowerCase() ?? current.emailLower ?? null,
      phoneNumber: phoneNumber ?? current.phoneNumber ?? null,
      phoneVerified: Boolean(phoneNumber),
      status: "approved",
      role: "admin",
      updatedAtMs: Date.now(),
    }, { merge: true });
    let record = { ...current, role: "admin", status: "approved", phoneNumber: phoneNumber ?? current.phoneNumber };
    if (!hasConfiguredAdminCode(record)) {
      const initialAdminCode = process.env.ADMIN_LOGIN_CODE;
      if (!/^\d{6}$/.test(initialAdminCode ?? "")) {
        throw authFailure(503, "Admin sign-in is not configured. Set the ADMIN_LOGIN_CODE secret in Cloud Run.");
      }
      const salt = randomBytes(16).toString("base64url");
      const hash = await pinDigest(initialAdminCode, salt);
      await firestore().runTransaction(async (transaction) => {
        const latest = await transaction.get(ref);
        const latestRecord = latest.exists ? latest.data() : {};
        if (!hasConfiguredAdminCode(latestRecord)) {
          transaction.set(ref, {
            adminCodeSalt: salt,
            adminCodeHash: hash,
            pinSetDay: indiaDateKey(),
            updatedAtMs: Date.now(),
          }, { merge: true });
        }
      });
      const refreshed = await ref.get();
      record = { ...(refreshed.exists ? refreshed.data() : {}), role: "admin", status: "approved" };
    }
    return {
      record,
      role: "admin",
      pinConfigured: hasConfiguredAdminCode(record),
    };
  }

  const ref = accessRef(decoded.uid);
  let snapshot = await ref.get();
  if (!snapshot.exists && decoded.email_verified === true && typeof decoded.email === "string") {
    const matches = await firestore().collection("appUsers")
      .where("emailLower", "==", decoded.email.toLowerCase())
      .limit(10)
      .get();
    const approvedMatch = matches.docs.find((document) => document.get("status") === "approved");
    if (approvedMatch) {
      const linked = approvedMatch.data();
      await ref.set({
        ...linked,
        uid: decoded.uid,
        role: "user",
        email: decoded.email,
        emailLower: decoded.email.toLowerCase(),
        linkedAtMs: Date.now(),
      });
      snapshot = await ref.get();
    }
  }
  if (!snapshot.exists) {
    throw authFailure(403, "This account is not provisioned. Register and wait for administrator approval.");
  }
  const record = snapshot.data();
  if (record.status !== "approved") {
    throw authFailure(403, record.status === "denied"
      ? "Access to this workspace was not approved. Contact the administrator."
      : "Your registration is awaiting administrator approval.");
  }
  return {
    record,
    role: "user",
    pinConfigured: hasConfiguredPin(record),
  };
}

async function verifyFirebaseIdToken(idToken) {
  if (typeof idToken !== "string" || idToken.length > 12_000) {
    throw authFailure(400, "A valid Firebase sign-in token is required.");
  }
  try {
    return await firebaseAuth().verifyIdToken(idToken);
  } catch (error) {
    const invalidTokenCodes = new Set([
      "auth/argument-error",
      "auth/invalid-id-token",
      "auth/id-token-expired",
      "auth/id-token-revoked",
      "auth/invalid-user-token",
    ]);
    if (invalidTokenCodes.has(error.code)) {
      throw authFailure(401, "The sign-in token was rejected. Sign in again.");
    }
    throw error;
  }
}

function clientIdentity(decoded, access) {
  return {
    email: typeof decoded.email === "string" ? decoded.email.slice(0, 256) : access.record.email ?? null,
    displayName: typeof decoded.name === "string"
      ? decoded.name.slice(0, 256)
      : access.record.name ?? null,
    role: access.role,
    phoneNumber: typeof decoded.phone_number === "string"
      ? decoded.phone_number
      : access.record.phoneNumber ?? null,
    pinConfigured: access.pinConfigured,
  };
}

async function requireAdmin(request, response) {
  const session = getAppSession(request);
  if (!session) {
    sendJson(response, 401, { error: "Sign in to this private workspace first." });
    return null;
  }
  if (session.role !== "admin") {
    sendJson(response, 403, { error: "Administrator access is required." });
    return null;
  }
  return session;
}

function codeDigest(kind, uid, code, dayKey = "") {
  const secret = signingSecret();
  if (!secret) throw new Error("APP_SESSION_SECRET is not configured.");
  return createHmac("sha256", secret)
    .update(`${kind}:${uid}:${dayKey}:${code}`)
    .digest("hex");
}

function generateLoginCode() {
  return String(randomInt(0, 10_000)).padStart(4, "0");
}

function twilioConfigured() {
  return Boolean(process.env.TWILIO_ACCOUNT_SID
    && process.env.TWILIO_AUTH_TOKEN
    && process.env.TWILIO_FROM_NUMBER);
}

async function sendSms(phoneNumber, body) {
  if (!twilioConfigured()) {
    throw authFailure(503, "SMS delivery is not configured. Add the Twilio credentials to the server environment.");
  }
  const accountSid = process.env.TWILIO_ACCOUNT_SID;
  const form = new URLSearchParams({
    To: phoneNumber,
    From: process.env.TWILIO_FROM_NUMBER,
    Body: body,
  });
  const authorization = Buffer.from(`${accountSid}:${process.env.TWILIO_AUTH_TOKEN}`).toString("base64");
  const response = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${accountSid}/Messages.json`, {
    method: "POST",
    headers: {
      Authorization: `Basic ${authorization}`,
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: form,
    signal: AbortSignal.timeout(20_000),
  });
  if (!response.ok) {
    console.error("SMS provider rejected a delivery request:", response.status);
    throw authFailure(502, "The SMS provider could not deliver the code. Try again later.");
  }
}

async function sendEmailCode(email, name, code) {
  if (!process.env.RESEND_API_KEY || !process.env.RESEND_FROM_EMAIL) {
    throw authFailure(503, "Email verification is not configured. Add the Resend API key and verified sender to the server environment.");
  }
  const response = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${process.env.RESEND_API_KEY}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      from: process.env.RESEND_FROM_EMAIL,
      to: [email],
      subject: "Chayas email verification",
      text: `Hello ${name}, your verification code is ${code}. It expires in 10 minutes. If you did not request this, ignore this email.`,
    }),
    signal: AbortSignal.timeout(20_000),
  });
  if (!response.ok) {
    console.error("Email provider rejected a verification message:", response.status);
    throw authFailure(502, "The email provider could not deliver the verification code. Try again later.");
  }
}

async function findApprovedPhoneAccount(phoneNumber) {
  let firebaseUser;
  try {
    firebaseUser = await firebaseAuth().getUserByPhoneNumber(phoneNumber);
  } catch (error) {
    if (error.code === "auth/user-not-found") return null;
    throw error;
  }
  const snapshot = await accessRef(firebaseUser.uid).get();
  if ((!snapshot.exists || snapshot.get("status") !== "approved") && phoneNumber !== ADMIN_PHONE) return null;
  if (!snapshot.exists && phoneNumber === ADMIN_PHONE) {
    return { firebaseUser, record: { status: "approved", role: "admin", phoneNumber } };
  }
  return { firebaseUser, record: snapshot.data() };
}

function clientIp(request) {
  return request.headers["x-forwarded-for"]?.split(",")[0]?.trim()
    ?? request.socket.remoteAddress
    ?? "unknown";
}

function checkLoginThrottle(request, response) {
  const ip = clientIp(request);
  const attempt = loginAttempts.get(ip);
  if (attempt && attempt.blockedUntil > Date.now()) {
    sendJson(response, 429, { error: "Too many sign-in attempts. Try again in 15 minutes." });
    return false;
  }
  return true;
}

function recordLoginFailure(request) {
  const ip = clientIp(request);
  const previous = loginAttempts.get(ip);
  const current = previous && Date.now() - previous.windowStarted < 15 * 60 * 1000
    ? previous
    : { windowStarted: Date.now(), failures: 0, blockedUntil: 0 };
  current.failures += 1;
  if (current.failures >= 5) current.blockedUntil = Date.now() + 15 * 60 * 1000;
  loginAttempts.set(ip, current);
}

async function verifyLoginCode(ref, uid, code, kind, dayKey = "") {
  const now = Date.now();
  return firestore().runTransaction(async (transaction) => {
    const snapshot = await transaction.get(ref);
    if (!snapshot.exists) return false;
    const challenge = snapshot.data();
    if (challenge.expiresAtMs <= now || challenge.attempts >= 5 || challenge.usedAtMs) return false;
    const valid = safeEqual(challenge.codeHash, codeDigest(kind, uid, code, dayKey));
    if (valid) {
      transaction.update(ref, { usedAtMs: now });
      return true;
    }
    transaction.update(ref, { attempts: FieldValue.increment(1) });
    return false;
  });
}

function pinDigest(pin, salt) {
  return scryptAsync(pin, salt, 64).then((value) => Buffer.from(value).toString("hex"));
}

function hasConfiguredAdminCode(record) {
  return typeof record?.adminCodeSalt === "string" && record.adminCodeSalt.length > 0
    && typeof record?.adminCodeHash === "string" && record.adminCodeHash.length > 0;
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
    const frontMonthByUnderlying = new Map();
    for (const row of rows) {
      if (row.segment !== "MCX_FO" || row.instrument_type !== "FUT"
        || !row.instrument_key || !(Number(row.expiry) > now)) continue;
      const root = String(row.underlying_symbol || row.name || row.trading_symbol?.split(/\s+FUT\b/i)[0] || "").trim();
      if (!root) continue;
      const key = root.toUpperCase();
      const previous = frontMonthByUnderlying.get(key);
      if (!previous || Number(row.expiry) < Number(previous.expiry)) {
        frontMonthByUnderlying.set(key, row);
      }
    }
    return [...frontMonthByUnderlying.values()]
      .sort((left, right) => String(left.name || left.trading_symbol).localeCompare(String(right.name || right.trading_symbol)))
      .map((row) => {
        const root = String(row.underlying_symbol || row.name || row.trading_symbol?.split(/\s+FUT\b/i)[0] || "").trim();
        const alias = commodityAliases.find((item) => root.toUpperCase().startsWith(item.symbol)
          || row.trading_symbol?.toUpperCase().startsWith(item.contractPrefix));
        return {
          ...normalizeInstrument(row, "commodity"),
          name: alias?.name ?? row.name ?? root,
          symbol: alias?.symbol ?? root,
        };
      });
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

function subscribeRequest(keys, method = "sub") {
  return Buffer.from(JSON.stringify({
    guid: randomUUID(),
    method,
    data: { mode: "full", instrumentKeys: keys },
  }));
}

const marketStreamManager = createMarketStreamManager({
  WebSocket,
  subscribeRequest,
  decodeMessage(data) {
    const decoded = feedResponseType.decode(data);
    return feedResponseType.toObject(decoded, { longs: String, enums: String });
  },
});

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


async function buildStockScreener(token) {
  const master = await fetchInstrumentMaster();
  const now = Date.now();
  const equityByKey = new Map(master
    .filter((row) => row.segment === "NSE_EQ" && row.instrument_type === "EQ")
    .map((row) => [row.instrument_key, row]));
  const optionRows = master.filter((row) => row.segment === "NSE_FO"
    && ["CE", "PE"].includes(row.instrument_type)
    && row.underlying_type === "EQUITY"
    && row.underlying_key && equityByKey.has(row.underlying_key)
    && Number(row.expiry) > now);
  const underlyings = [...new Set(optionRows.map((row) => row.underlying_key))];
  if (underlyings.length === 0) {
    return { candidates: [], scanned: 0, source: "Upstox NSE F&O option-chain open interest" };
  }

  const quoteMap = new Map();
  for (let offset = 0; offset < underlyings.length; offset += 500) {
    const batch = underlyings.slice(offset, offset + 500);
    const query = new URLSearchParams({ instrument_key: batch.join(",") });
    const result = await upstoxJson(`/v3/market-quote/quotes?${query}`, token);
    for (const [key, value] of Object.entries(result.data ?? {})) {
      const instrumentKey = value.instrument_token ?? key.replace(":", "|");
      const quote = parseQuote(instrumentKey, value);
      if (quote) quoteMap.set(instrumentKey, quote);
    }
  }

  const expiryByUnderlying = new Map();
  for (const row of optionRows) {
    const previous = expiryByUnderlying.get(row.underlying_key);
    if (!previous || Number(row.expiry) < Number(previous.expiry)) {
      expiryByUnderlying.set(row.underlying_key, row);
    }
  }

  const candidates = [];
  let cursor = 0;
  let scanned = 0;
  const workers = Array.from({ length: Math.min(5, underlyings.length) }, async () => {
    while (cursor < underlyings.length) {
      const instrumentKey = underlyings[cursor++];
      const expiryRow = expiryByUnderlying.get(instrumentKey);
      if (!expiryRow) continue;
      const expiry = new Date(Number(expiryRow.expiry)).toISOString().slice(0, 10);
      try {
        const params = new URLSearchParams({ instrument_key: instrumentKey, expiry_date: expiry });
        const chain = await upstoxJson(`/v2/option/chain?${params}`, token);
        const rows = chain.data ?? [];
        if (rows.length === 0) continue;
        const callOi = rows.reduce((sum, row) => sum + (finiteOrNull(row.call_options?.market_data?.oi) ?? 0), 0);
        const putOi = rows.reduce((sum, row) => sum + (finiteOrNull(row.put_options?.market_data?.oi) ?? 0), 0);
        const totalOi = callOi + putOi;
        if (totalOi <= 0) continue;
        scanned += 1;
        const quote = quoteMap.get(instrumentKey);
        const stock = equityByKey.get(instrumentKey);
        const callMax = rows.reduce((best, row) => (finiteOrNull(row.call_options?.market_data?.oi) ?? 0) > (finiteOrNull(best?.call_options?.market_data?.oi) ?? 0) ? row : best, null);
        const putMax = rows.reduce((best, row) => (finiteOrNull(row.put_options?.market_data?.oi) ?? 0) > (finiteOrNull(best?.put_options?.market_data?.oi) ?? 0) ? row : best, null);
        candidates.push({
          instrumentKey,
          symbol: stock?.trading_symbol ?? instrumentKey,
          name: stock?.name ?? stock?.short_name ?? stock?.trading_symbol ?? instrumentKey,
          lastPrice: quote?.lastPrice ?? null,
          changePercent: quote?.previousClose && quote.previousClose > 0
            ? (quote.lastPrice - quote.previousClose) / quote.previousClose * 100 : null,
          volume: quote?.volume ?? null,
          expiry,
          callOi,
          putOi,
          totalOi,
          pcr: callOi > 0 ? putOi / callOi : null,
          maxCallOiStrike: callMax ? finiteOrNull(callMax.strike_price) : null,
          maxPutOiStrike: putMax ? finiteOrNull(putMax.strike_price) : null,
        });
      } catch {
        // An unavailable option chain is excluded; it must not be ranked as zero or guessed.
      }
    }
  });
  await Promise.all(workers);

  // Blend relative ranks so large OI values and percentage moves can be compared
  // without one raw unit dominating the other. Absolute daily move treats sharp
  // rises and falls as equally notable; the signed move remains visible in the UI.
  const percentileRank = (value, values) => {
    if (!Number.isFinite(value) || values.length <= 1) return 0.5;
    const below = values.filter((candidate) => candidate < value).length;
    const equal = values.filter((candidate) => candidate === value).length;
    return (below + Math.max(0, equal - 1) / 2) / (values.length - 1);
  };
  const oiValues = candidates.map((item) => item.totalOi).filter(Number.isFinite);
  const moveValues = candidates
    .map((item) => item.changePercent === null ? null : Math.abs(item.changePercent))
    .filter((value) => value !== null && Number.isFinite(value));
  for (const item of candidates) {
    const oiStrength = percentileRank(item.totalOi, oiValues);
    const dailyMove = item.changePercent === null
      ? 0.5
      : percentileRank(Math.abs(item.changePercent), moveValues);
    item.oiStrengthScore = Math.round(oiStrength * 100);
    item.dailyMoveScore = item.changePercent === null ? null : Math.round(dailyMove * 100);
    item.combinedScore = Math.round((oiStrength * 0.7 + dailyMove * 0.3) * 1000) / 10;
  }
  candidates.sort((left, right) => right.combinedScore - left.combinedScore
    || right.totalOi - left.totalOi
    || Math.abs(right.changePercent ?? 0) - Math.abs(left.changePercent ?? 0));
  return {
    candidates: candidates.slice(0, 10),
    scanned,
    rankingWeights: { openInterest: 70, dailyAbsolutePriceMove: 30 },
    source: "Upstox NSE F&O nearest-expiry option chains and daily cash-market quote change; composite rank 70% OI / 30% absolute daily move",
    generatedAt: Date.now(),
  };
}

async function serveApi(request, response, url) {
  if (url.pathname === "/api/health" && request.method === "GET") {
    return sendJson(response, 200, { ok: true, service: "chayas" });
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

  if (url.pathname === "/api/access/register" && request.method === "POST") {
    if (!checkRegistrationThrottle(request, response)) return;
    const notReady=appNotReadyReason(); if(notReady) return sendJson(response,503,{error:notReady});
    const body=await readJsonBody(request), name=typeof body.name==="string"?body.name.trim().slice(0,80):"", email=typeof body.email==="string"?body.email.trim().toLowerCase():"", phone=normalizePhoneNumber(body.phoneNumber);
    if(!name||!email||!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)||email.length>254||!phone) return sendJson(response,400,{error:"Enter your name, a valid email address and a valid mobile number."});
    if(email===ADMIN_EMAIL||phone===ADMIN_PHONE) return sendJson(response,409,{error:"This contact is reserved for the administrator."});
    try {
      const auth=firebaseAuth();
      const [byEmail,byPhone]=await Promise.all([
        auth.getUserByEmail(email).catch(e=>e.code==="auth/user-not-found"?null:Promise.reject(e)),
        auth.getUserByPhoneNumber(phone).catch(e=>e.code==="auth/user-not-found"?null:Promise.reject(e))
      ]);
      if(byEmail||byPhone) return sendJson(response,409,{error:"That email or mobile number is already registered."});
      const user=await auth.createUser({email,phoneNumber:phone,displayName:name,emailVerified:false});
      const now=Date.now();
      await accessRef(user.uid).set({uid:user.uid,name,email,emailLower:email,phoneNumber:phone,role:"user",status:"pending",createdAtMs:now,updatedAtMs:now});
      return sendJson(response,201,{registered:true,status:"pending"});
    } catch(e) {
      if(["auth/email-already-exists","auth/phone-number-already-exists"].includes(e.code)) return sendJson(response,409,{error:"That email or mobile number is already registered."});
      throw e;
    }
  }
  if (url.pathname === "/api/access/login" && request.method === "POST") {
    if(!checkLoginThrottle(request,response)) return;
    const body=await readJsonBody(request), phone=normalizePhoneNumber(body.phoneNumber), code=typeof body.code==="string"?body.code.trim():"";
    if(!phone||!/^\d{6}$/.test(code)){recordLoginFailure(request);return sendJson(response,400,{error:"Enter your registered mobile number and 6-digit access code."});}
    let user=null; try{user=await firebaseAuth().getUserByPhoneNumber(phone);}catch(e){if(e.code!=="auth/user-not-found")throw e;}
    const snap=user?await accessRef(user.uid).get():null, record=snap?.exists?snap.data():null;
    if(!record||record.status!=="approved"||!record.userCodeSalt||!record.userCodeHash){recordLoginFailure(request);return sendJson(response,401,{error:"Mobile number or access code is incorrect, or the account is not approved."});}
    const candidate=await pinDigest(code,record.userCodeSalt);
    if(!safeEqual(candidate,record.userCodeHash)){recordLoginFailure(request);return sendJson(response,401,{error:"Mobile number or access code is incorrect."});}
    loginAttempts.delete(clientIp(request));
    const expiresAt=sessionExpiry(), maxAge=Math.max(60,Math.floor((expiresAt-Date.now())/1000));
    setCookie(response,appCookie,appSessionValue(user.uid,expiresAt,{email:record.email,displayName:record.name,role:"user",phoneNumber:record.phoneNumber,pinConfigured:true}),maxAge);
    return sendJson(response,200,{authenticated:true,uid:user.uid});
  }
  if (url.pathname === "/api/access/admin-login" && request.method === "POST") {
    if(!checkLoginThrottle(request,response)) return;
    const body=await readJsonBody(request), email=typeof body.email==="string"?body.email.trim().toLowerCase():"", code=typeof body.code==="string"?body.code.trim():"", configured=process.env.ADMIN_LOGIN_CODE??"";
    if(email!==ADMIN_EMAIL||!/^\d{6}$/.test(code)||!/^\d{6}$/.test(configured)||!safeEqual(code,configured)){recordLoginFailure(request);return sendJson(response,401,{error:"Admin email or access code is incorrect."});}
    let user;try{user=await firebaseAuth().getUserByEmail(ADMIN_EMAIL);}catch(e){if(e.code==="auth/user-not-found")return sendJson(response,503,{error:"Sign in once with the Admin Google account before using Admin code login."});else throw e;}
    if (user.emailVerified !== true) return sendJson(response, 403, { error: "The Admin Firebase email must be verified before code login can be used." });
    const expiresAt=sessionExpiry(),maxAge=Math.max(60,Math.floor((expiresAt-Date.now())/1000));
    setCookie(response,appCookie,appSessionValue(user.uid,expiresAt,{email:ADMIN_EMAIL,displayName:user.displayName??"Administrator",role:"admin",phoneNumber:user.phoneNumber??null,pinConfigured:true}),maxAge);
    loginAttempts.delete(clientIp(request));return sendJson(response,200,{authenticated:true,uid:user.uid});
  }

  const activeSession = getAppSession(request);
  if (activeSession?.role === "user" && url.pathname !== "/api/logout") {
    const activeUser = await accessRef(activeSession.uid).get();
    if (!activeUser.exists || activeUser.get("status") !== "approved") {
      clearCookie(response, appCookie);
      return sendJson(response, 403, { error: "This account is no longer approved. Contact the administrator." });
    }
  }

  if ([
    "/api/auth/pin/status", "/api/auth/session", "/api/auth/register",
    "/api/auth/register/email-verify", "/api/auth/token/request", "/api/auth/token/verify",
  ].includes(url.pathname)) {
    return sendJson(response, 410, { error: "The old OTP/PIN sign-in flow is disabled. Use Admin-approved access codes." });
  }
  if (url.pathname === "/api/auth/pin/status" && request.method === "POST") {
    const notReady = appNotReadyReason();
    if (notReady) return sendJson(response, 503, { error: notReady });
    if (!checkLoginThrottle(request, response)) return;
    const body = await readJsonBody(request);
    let decoded;
    try {
      decoded = await verifyFirebaseIdToken(body.idToken);
    } catch (error) {
      if (error.status === 401) {
        recordLoginFailure(request);
        return sendJson(response, 401, { error: error.message });
      }
      throw error;
    }
    const access = await getApprovedAccess(decoded);
    return sendJson(response, 200, { pinConfigured: access.pinConfigured, isAdmin: access.role === "admin" });
  }
  if (url.pathname === "/api/auth/session" && request.method === "POST") {
    const notReady = appNotReadyReason();
    if (notReady) return sendJson(response, 503, { error: notReady });
    if (!checkLoginThrottle(request, response)) return;
    const body = await readJsonBody(request);
    let decoded;
    try {
      decoded = await verifyFirebaseIdToken(body.idToken);
    } catch (error) {
      if (error.status === 401) {
        recordLoginFailure(request);
        return sendJson(response, 401, { error: error.message });
      }
      throw error;
    }
    if (typeof decoded.uid !== "string" || !decoded.uid
      || !Number.isFinite(decoded.exp) || !Number.isFinite(decoded.auth_time)) {
      return sendJson(response, 401, { error: "The sign-in token is incomplete or expired." });
    }
    const access = await getApprovedAccess(decoded);
    const pin = typeof body.pin === "string" ? body.pin : "";
    if (!/^\d{6}$/.test(pin)) {
      recordLoginFailure(request);
      return sendJson(response, 400, { error: "Enter a 6-digit PIN to complete sign-in." });
    }
    const storedCode = access.role === "admin"
      ? { salt: access.record.adminCodeSalt, hash: access.record.adminCodeHash }
      : { salt: access.record.pinSalt, hash: access.record.pinHash };
    if (access.pinConfigured) {
      const candidate = await pinDigest(pin, storedCode.salt);
      if (!safeEqual(candidate, storedCode.hash)) {
        recordLoginFailure(request);
        return sendJson(response, 401, { error: "The PIN is incorrect." });
      }
    } else {
      if (body.setupPin !== true) {
        return sendJson(response, 409, { error: "Create today's PIN to complete sign-in." });
      }
      const salt = randomBytes(16).toString("base64url");
      const hash = await pinDigest(pin, salt);
      await accessRef(decoded.uid).set({
        ...(access.role === "admin"
          ? { adminCodeSalt: salt, adminCodeHash: hash }
          : { pinSalt: salt, pinHash: hash }),
        pinSetDay: indiaDateKey(),
        updatedAtMs: Date.now(),
      }, { merge: true });
    }
    loginAttempts.delete(clientIp(request));
    const identity = clientIdentity(decoded, { ...access, pinConfigured: true });
    const expiresAt = sessionExpiry(Date.now(), decoded.auth_time, decoded.exp);
    const maxAge = Math.floor((expiresAt - Date.now()) / 1000);
    if (maxAge <= 0) return sendJson(response, 401, { error: "The sign-in token has expired. Sign in again." });
    setCookie(response, appCookie, appSessionValue(decoded.uid, expiresAt, identity), maxAge);
    return sendJson(response, 200, { authenticated: true, uid: decoded.uid, ...identity, expiresAt });
  }
  if (url.pathname === "/api/auth/register" && request.method === "POST") {
    const notReady = appNotReadyReason();
    if (notReady) return sendJson(response, 503, { error: notReady });
    const body = await readJsonBody(request);
    const decoded = await verifyFirebaseIdToken(body.idToken);
    const name = typeof body.name === "string" ? body.name.trim().slice(0, 80) : "";
    const email = typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
    const phoneNumber = normalizePhoneNumber(body.phoneNumber);
    if (!name) return sendJson(response, 400, { error: "Name is required." });
    if (!phoneNumber || decoded.phone_number !== phoneNumber) {
      return sendJson(response, 403, { error: "Verify the same mobile number entered in the registration form." });
    }
    if (email && (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254)) {
      return sendJson(response, 400, { error: "Enter a valid email address or leave it blank." });
    }
    if (isAdminIdentity(decoded)) {
      return sendJson(response, 409, { error: "The administrator account does not need registration." });
    }
    if (email === ADMIN_EMAIL) {
      return sendJson(response, 409, { error: "That email is reserved for the administrator account." });
    }
    if (email) {
      const emailMatches = await firestore().collection("appUsers")
        .where("emailLower", "==", email)
        .limit(10)
        .get();
      if (emailMatches.docs.some((document) => document.id !== decoded.uid)) {
        return sendJson(response, 409, { error: "That email is already associated with another account." });
      }
    }
    const ref = accessRef(decoded.uid);
    const existing = await ref.get();
    if (existing.exists && ["approved", "denied"].includes(existing.get("status"))) {
      return sendJson(response, 409, { error: "This account already has an administrator decision." });
    }
    const now = Date.now();
    await ref.set({
      uid: decoded.uid,
      name,
      email: email || null,
      emailLower: email || null,
      emailVerified: !email,
      phoneNumber,
      phoneVerified: true,
      role: "user",
      status: "pending",
      createdAtMs: existing.exists ? existing.get("createdAtMs") ?? now : now,
      updatedAtMs: now,
      ...(!email ? {
        emailOtpHash: FieldValue.delete(),
        emailOtpExpiresAtMs: FieldValue.delete(),
        emailOtpAttempts: FieldValue.delete(),
        emailOtpNonce: FieldValue.delete(),
      } : {}),
    }, { merge: true });
    if (email) {
      const code = String(randomInt(100_000, 1_000_000));
      const nonce = randomUUID();
      const emailOtpExpiresAtMs = now + 10 * 60 * 1000;
      const issuance = await firestore().runTransaction(async (transaction) => {
        const previous = await transaction.get(ref);
        const lastSentAtMs = previous.exists ? previous.get("emailOtpSentAtMs") ?? 0 : 0;
        if (lastSentAtMs && now - lastSentAtMs < 60_000) return "cooldown";
        const previousWindow = previous.exists ? previous.get("emailOtpWindowMs") ?? 0 : 0;
        const requestCount = previous.exists && now - previousWindow < 60 * 60 * 1000
          ? previous.get("emailOtpRequestCount") ?? 0
          : 0;
        if (requestCount >= 5) return "hourly-limit";
        transaction.set(ref, {
          emailOtpHash: codeDigest("email-otp", decoded.uid, code),
          emailOtpExpiresAtMs,
          emailOtpAttempts: 0,
          emailOtpNonce: nonce,
          emailOtpSentAtMs: now,
          emailOtpWindowMs: requestCount === 0 ? now : previousWindow,
          emailOtpRequestCount: requestCount + 1,
        }, { merge: true });
        return "issued";
      });
      if (issuance !== "issued") {
        return sendJson(response, 429, { error: issuance === "cooldown"
          ? "Wait one minute before requesting another email code."
          : "Email verification request limit reached. Try again in one hour." });
      }
      try {
        await sendEmailCode(email, name, code);
      } catch (error) {
        await firestore().runTransaction(async (transaction) => {
          const current = await transaction.get(ref);
          if (current.exists && current.get("emailOtpNonce") === nonce) {
            transaction.update(ref, {
              emailOtpHash: FieldValue.delete(),
              emailOtpExpiresAtMs: FieldValue.delete(),
              emailOtpNonce: FieldValue.delete(),
            });
          }
        });
        throw error;
      }
    }
    return sendJson(response, 200, { registered: true, emailVerificationRequired: Boolean(email) });
  }
  if (url.pathname === "/api/auth/register/email-verify" && request.method === "POST") {
    const notReady = appNotReadyReason();
    if (notReady) return sendJson(response, 503, { error: notReady });
    const body = await readJsonBody(request);
    const decoded = await verifyFirebaseIdToken(body.idToken);
    const code = typeof body.code === "string" ? body.code.trim() : "";
    if (!/^\d{6}$/.test(code)) return sendJson(response, 400, { error: "Enter the 6-digit email code." });
    const ref = accessRef(decoded.uid);
    const result = await firestore().runTransaction(async (transaction) => {
      const snapshot = await transaction.get(ref);
      if (!snapshot.exists || snapshot.get("status") !== "pending" || !snapshot.get("email")) {
        return "registration-missing";
      }
      if (snapshot.get("emailVerified") === true) return "verified";
      const expiresAt = snapshot.get("emailOtpExpiresAtMs");
      const attempts = snapshot.get("emailOtpAttempts") ?? 0;
      if (!snapshot.get("emailOtpHash") || expiresAt <= Date.now()) return "expired";
      if (attempts >= 5) return "locked";
      if (!safeEqual(snapshot.get("emailOtpHash"), codeDigest("email-otp", decoded.uid, code))) {
        transaction.update(ref, { emailOtpAttempts: FieldValue.increment(1) });
        return "invalid";
      }
      transaction.update(ref, {
        emailVerified: true,
        emailOtpHash: FieldValue.delete(),
        emailOtpExpiresAtMs: FieldValue.delete(),
        emailOtpAttempts: FieldValue.delete(),
        emailOtpNonce: FieldValue.delete(),
        updatedAtMs: Date.now(),
      });
      return "verified";
    });
    if (result !== "verified") {
      const messages = {
        "registration-missing": "No pending registration with an email address was found.",
        expired: "The email verification code expired. Submit registration again to request a new one.",
        locked: "Too many incorrect email codes. Submit registration again to request a new code.",
        invalid: "That email verification code is incorrect.",
      };
      return sendJson(response, result === "invalid" ? 401 : 400, { error: messages[result] });
    }
    return sendJson(response, 200, { emailVerified: true, awaitingApproval: true });
  }
  if (url.pathname === "/api/auth/token/request" && request.method === "POST") {
    const notReady = appNotReadyReason();
    if (notReady) return sendJson(response, 503, { error: notReady });
    if (!checkLoginThrottle(request, response)) return;
    const body = await readJsonBody(request);
    const phoneNumber = normalizePhoneNumber(body.phoneNumber);
    if (!phoneNumber) return sendJson(response, 400, { error: "Enter a valid mobile number with its country code." });
    const account = await findApprovedPhoneAccount(phoneNumber);
    if (!account) return sendJson(response, 200, { requested: true, message: "If this number is approved, a login code will be sent." });
    const now = Date.now();
    const ref = firestore().collection("loginChallenges").doc(account.firebaseUser.uid);
    const code = generateLoginCode();
    const nonce = randomUUID();
    const issuance = await firestore().runTransaction(async (transaction) => {
      const previous = await transaction.get(ref);
      const lastSentAtMs = previous.exists ? previous.get("sentAtMs") ?? 0 : 0;
      if (lastSentAtMs && now - lastSentAtMs < 60_000) return "cooldown";
      const previousWindow = previous.exists ? previous.get("requestWindowMs") ?? 0 : 0;
      const requestCount = previous.exists
        && now - previousWindow < 60 * 60 * 1000
        ? previous.get("requestCount") ?? 0
        : 0;
      if (requestCount >= 5) return "hourly-limit";
      transaction.set(ref, {
        codeHash: codeDigest("requested-login", account.firebaseUser.uid, code),
        expiresAtMs: now + 10 * 60 * 1000,
        sentAtMs: now,
        attempts: 0,
        nonce,
        requestWindowMs: requestCount === 0 ? now : previousWindow,
        requestCount: requestCount + 1,
      });
      return "issued";
    });
    if (issuance !== "issued") {
      return sendJson(response, 429, { error: issuance === "cooldown"
        ? "Wait one minute before requesting another code."
        : "Login-code request limit reached. Try again in one hour." });
    }
    try {
      await sendSms(phoneNumber, `Chayas login code: ${code}. Expires in 10 minutes. Do not share it.`);
    } catch (error) {
      await firestore().runTransaction(async (transaction) => {
        const current = await transaction.get(ref);
        if (current.exists && current.get("nonce") === nonce) {
          transaction.update(ref, {
            codeHash: FieldValue.delete(),
            expiresAtMs: FieldValue.delete(),
            attempts: FieldValue.delete(),
            nonce: FieldValue.delete(),
          });
        }
      });
      throw error;
    }
    loginAttempts.delete(clientIp(request));
    return sendJson(response, 200, { requested: true, message: "A login code was sent to your mobile number." });
  }
  if (url.pathname === "/api/auth/token/verify" && request.method === "POST") {
    const notReady = appNotReadyReason();
    if (notReady) return sendJson(response, 503, { error: notReady });
    if (!checkLoginThrottle(request, response)) return;
    const body = await readJsonBody(request);
    const phoneNumber = normalizePhoneNumber(body.phoneNumber);
    const code = typeof body.code === "string" ? body.code.trim() : "";
    if (!phoneNumber || !isFourDigitLoginCode(code)) {
      recordLoginFailure(request);
      return sendJson(response, 400, { error: "Enter a valid mobile number and 4-digit code." });
    }
    const account = await findApprovedPhoneAccount(phoneNumber);
    if (!account) {
      recordLoginFailure(request);
      return sendJson(response, 401, { error: "The mobile number or code is invalid, expired, or not approved." });
    }
    const challengeRef = firestore().collection("loginChallenges").doc(account.firebaseUser.uid);
    const challenge = await challengeRef.get();
    let verified = false;
    if (challenge.exists && challenge.get("codeHash")) {
      verified = await verifyLoginCode(challengeRef, account.firebaseUser.uid, code, "requested-login");
    }
    if (!verified) {
      const dayKey = indiaDateKey();
      const dailyRef = firestore().collection("dailyLoginCodes").doc(account.firebaseUser.uid);
      const daily = await dailyRef.get();
      if (daily.exists && daily.get("dayKey") === dayKey) {
        verified = await verifyLoginCode(dailyRef, account.firebaseUser.uid, code, "daily-login", dayKey);
      }
    }
    if (!verified) {
      recordLoginFailure(request);
      return sendJson(response, 401, { error: "The mobile number or code is invalid, expired, or not approved." });
    }
    loginAttempts.delete(clientIp(request));
    return sendJson(response, 200, { customToken: await firebaseAuth().createCustomToken(account.firebaseUser.uid) });
  }
  if (url.pathname === "/api/auth/pin/login" && request.method === "POST") {
    return sendJson(response, 410, {
      error: "PIN is required after signing in with Google or a 4-digit token. Start with one of those methods.",
    });
  }
  if (url.pathname === "/api/auth/pin" && request.method === "POST") {
    if (!hasAppAccess(request, response)) return;
    const session = getAppSession(request);
    if (!session) return sendJson(response, 401, { error: "Account session expired. Sign in again." });
    const body = await readJsonBody(request);
    const pin = typeof body.pin === "string" ? body.pin : "";
    if (!/^\d{6}$/.test(pin)) return sendJson(response, 400, { error: "Choose a 6-digit numeric PIN." });
    const salt = randomBytes(16).toString("base64url");
    const hash = await pinDigest(pin, salt);
    await accessRef(session.uid).set({
      ...(session.role === "admin"
        ? { adminCodeSalt: salt, adminCodeHash: hash }
        : { pinSalt: salt, pinHash: hash }),
      pinSetDay: indiaDateKey(),
      updatedAtMs: Date.now(),
    }, { merge: true });
    const expiresIn = Math.floor((session.expiresAt - Date.now()) / 1000);
    if (expiresIn <= 0) return sendJson(response, 401, { error: "Account session expired. Sign in again." });
    setCookie(response, appCookie, appSessionValue(session.uid, session.expiresAt, {
      email: session.email,
      displayName: session.displayName,
      role: session.role,
      phoneNumber: session.phoneNumber,
      pinConfigured: true,
    }), expiresIn);
    return sendJson(response, 200, { pinConfigured: true, validUntilIstMidnight: nextIndiaMidnight() });
  }
  if (url.pathname === "/api/internal/daily-login-codes" && request.method === "POST") {
    const notReady = appNotReadyReason();
    if (notReady) return sendJson(response, 503, { error: notReady });
    const expected = process.env.DAILY_TOKEN_JOB_SECRET;
    const supplied = request.headers["x-pulse-daily-token-secret"] ?? "";
    if (!expected || !safeEqual(supplied, expected)) {
      return sendJson(response, 401, { error: "Scheduled token job is not authorized." });
    }
    if (!twilioConfigured()) {
      return sendJson(response, 503, { error: "SMS delivery is not configured for daily login codes." });
    }
    const dayKey = indiaDateKey();
    const expiresAtMs = nextIndiaMidnight();
    const approved = await firestore().collection("appUsers").where("status", "==", "approved").get();
    let sent = 0;
    let failed = 0;
    let alreadyIssued = 0;
    let skipped = 0;
    const processedPhones = new Set();
    for (const userDoc of approved.docs) {
      const user = userDoc.data();
      const phoneNumber = normalizePhoneNumber(user.phoneNumber);
      if (!phoneNumber || processedPhones.has(phoneNumber)) {
        skipped += 1;
        continue;
      }
      processedPhones.add(phoneNumber);
      let phoneUser;
      try {
        phoneUser = await firebaseAuth().getUserByPhoneNumber(phoneNumber);
      } catch (error) {
        if (error.code !== "auth/user-not-found") throw error;
      }
      if (!phoneUser) {
        skipped += 1;
        continue;
      }
      const phoneUserAccess = await accessRef(phoneUser.uid).get();
      if ((!phoneUserAccess.exists || phoneUserAccess.get("status") !== "approved")
        && phoneNumber !== ADMIN_PHONE) {
        skipped += 1;
        continue;
      }
      const ref = firestore().collection("dailyLoginCodes").doc(phoneUser.uid);
      const current = await ref.get();
      if (current.exists && current.get("dayKey") === dayKey && current.get("codeHash")) {
        alreadyIssued += 1;
        continue;
      }
      const code = generateLoginCode();
      try {
        await sendSms(phoneNumber, `Chayas daily login code for ${dayKey}: ${code}. Expires at midnight IST. Do not share it.`);
        await ref.set({
          codeHash: codeDigest("daily-login", phoneUser.uid, code, dayKey),
          dayKey,
          expiresAtMs,
          attempts: 0,
          sentAtMs: Date.now(),
        });
        sent += 1;
      } catch (error) {
        failed += 1;
        console.error("Could not issue a daily login code for an approved account:", error.message);
      }
    }
    return sendJson(response, failed ? 503 : 200, { dayKey, sent, failed, alreadyIssued, skipped });
  }

  if (url.pathname === "/api/admin/registrations" && request.method === "GET") {
    const session=await requireAdmin(request,response);if(!session)return;
    const [pending,approved]=await Promise.all([firestore().collection("appUsers").where("status","==","pending").limit(100).get(),firestore().collection("appUsers").where("status","==","approved").limit(200).get()]);
    const map=d=>{const u=d.data();return{uid:d.id,name:u.name??"—",email:u.email??null,phoneNumber:u.phoneNumber??null,createdAtMs:u.createdAtMs??0,hasCode:Boolean(u.userCodeHash)};};
    return sendJson(response,200,{registrations:pending.docs.map(map).sort((x,y)=>x.createdAtMs-y.createdAtMs),approvedUsers:approved.docs.filter(d=>d.get("role")!=="admin").map(map).sort((x,y)=>x.name.localeCompare(y.name))});
  }
  if (url.pathname === "/api/admin/registrations" && request.method === "POST") {
    const session=await requireAdmin(request,response);if(!session)return;
    const body=await readJsonBody(request),uid=typeof body.uid==="string"?body.uid:"",action=body.action??body.decision;
    if(!/^[A-Za-z0-9_-]{1,128}$/.test(uid)||!["approve","deny","reset-code","block"].includes(action))return sendJson(response,400,{error:"Provide a valid user and Admin action."});
    const ref=accessRef(uid),snap=await ref.get();if(!snap.exists||snap.get("role")==="admin")return sendJson(response,404,{error:"User account was not found."});
    const current=snap.data();
    if(action==="deny"||action==="block"){
      const status=action==="deny"?"denied":"blocked";
      await ref.set({status,userCodeSalt:FieldValue.delete(),userCodeHash:FieldValue.delete(),updatedAtMs:Date.now(),blockedAtMs:Date.now(),blockedBy:session.uid},{merge:true});
      try{await firebaseAuth().updateUser(uid,{disabled:true});}catch{}
      if (action === "block") {
        profileCache.delete(uid);
        marketStreamManager.stop(uid);
        for (const client of marketClients) {
          if (client.uid === uid) client.socket.close(1008, "Account blocked by administrator");
        }
      }
      return sendJson(response,200,{updated:true,status});
    }
    if(action==="approve"&&current.status!=="pending")return sendJson(response,409,{error:"This registration is no longer pending."});
    if(action==="reset-code"&&current.status!=="approved")return sendJson(response,409,{error:"Only approved users can have their code reset."});
    const code=String(randomInt(100000,1000000)),salt=randomBytes(16).toString("base64url"),hash=await pinDigest(code,salt);
    await ref.set({status:"approved",role:"user",userCodeSalt:salt,userCodeHash:hash,codeIssuedAtMs:Date.now(),decidedAtMs:Date.now(),decidedBy:session.uid,updatedAtMs:Date.now()},{merge:true});
    try{await firebaseAuth().updateUser(uid,{disabled:false});}catch{}
    return sendJson(response,200,{updated:true,status:"approved",code});
  }
  if (url.pathname === "/api/paper-state" && ["GET", "PUT"].includes(request.method)) {
    if (!hasAppAccess(request, response)) return;
    const session = getAppSession(request);
    if (!session) return sendJson(response, 401, { error: "Account session expired. Sign in again." });
    const userId = createHash("sha256").update(session.uid).digest("hex");
    const document = firestore().collection("accounts").doc(userId).collection("paperTrading").doc("current");
    if (request.method === "GET") {
      try {
        const saved = await document.get();
        return sendJson(response, 200, { state: saved.exists ? saved.get("state") : null });
      } catch (error) {
        console.error("Could not load paper trading state:", error.message);
        return sendJson(response, 503, { error: "Persistent paper trading storage is unavailable. Check Firestore setup and service permissions." });
      }
    }
    const body = await readJsonBody(request, 4 * 1024 * 1024);
    if (!isPaperTradingState(body.state)) {
      return sendJson(response, 400, { error: "Paper trading state has an invalid shape." });
    }
    try {
      await document.set({ state: body.state, updatedAt: FieldValue.serverTimestamp() });
      return sendJson(response, 200, { saved: true });
    } catch (error) {
      console.error("Could not save paper trading state:", error.message);
      return sendJson(response, 503, { error: "Persistent paper trading storage is unavailable. Check Firestore setup and service permissions." });
    }
  }
  if (url.pathname === "/api/logout" && request.method === "POST") {
    const uid = getAppSession(request)?.uid;
    clearCookie(response, appCookie);
    clearCookie(response, tokenCookie);
    if (uid) profileCache.delete(uid);
    for (const client of marketClients) {
      if (uid && client.uid === uid) client.socket.close(1000, "Account signed out");
    }
    if (uid) marketStreamManager.stop(uid);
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
      role: session.role,
      phoneNumber: session.phoneNumber ?? null,
      pinConfigured: session.pinConfigured === true,
      expiresAt: session.expiresAt,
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
    let contextText = "";
    if (body.context && typeof body.context === "object") {
      try {
        contextText = JSON.stringify(body.context).slice(0, 20_000);
      } catch {
        return sendJson(response, 400, { error: "Dashboard context must be valid JSON data." });
      }
    } else if (typeof body.context === "string") {
      contextText = body.context.slice(0, 20_000);
    }
    const model = process.env.GEMINI_MODEL || "gemini-2.5-flash";
    const prompt = [
      "You are the market research assistant inside PulseOptimus Prime, an India-markets dashboard.",
      "Explain the supplied market observations clearly and distinguish measured facts from interpretation.",
      "Use only the supplied context; never invent prices, news, events, indicators, or missing data.",
      "If data is missing or stale, say so. Do not make guaranteed predictions or personalized investment recommendations.",
      "This application is paper-trading only and does not place broker orders. Encourage risk controls and explain uncertainty.",
      "Answer in concise, practical language. This is educational market analysis, not financial advice.",
      contextText ? "Current dashboard context (JSON):\n" + contextText : "No dashboard context was supplied.",
      "User question: " + body.message.trim(),
    ].join("\n\n");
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
      .join("\n")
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
    marketStreamManager.stop(session.uid);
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

  if (url.pathname === "/api/stock-screener" && request.method === "GET") {
    if (!hasAppAccess(request, response)) return;
    const token = decryptToken(request);
    if (!token) return sendJson(response, 401, { error: "Connect Upstox before running the stock screener." });
    const result = await buildStockScreener(token);
    return sendJson(response, 200, result);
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
  if (url.pathname === "/api/option-contracts" && request.method === "GET") {
    if (!hasAppAccess(request, response)) return;
    const token = decryptToken(request);
    if (!token) return sendJson(response, 401, { error: "Connect Upstox before requesting option contracts." });
    const underlyingKey = url.searchParams.get("instrumentKey") ?? "";
    const expiry = url.searchParams.get("expiry") ?? "";
    const side = url.searchParams.get("side") ?? "";
    if (!["CE", "PE"].includes(side)) return sendJson(response, 400, { error: "Option side must be CE or PE." });
    const authorized = await getAuthorizedKeys([underlyingKey]);
    if (authorized.length !== 1) return sendJson(response, 400, { error: "Underlying instrument key is not in the current Upstox instrument master." });
    if (!/^\d{4}-\d{2}-\d{2}$/.test(expiry) || !Number.isFinite(Date.parse(`${expiry}T00:00:00Z`))) {
      return sendJson(response, 400, { error: "A valid expiry date is required." });
    }
    const master = await fetchInstrumentMaster();
    const contracts = master.filter((item) =>
      item.underlying_key === underlyingKey
      && ["NSE_FO", "BSE_FO", "MCX_FO"].includes(item.segment)
      && item.instrument_type === side
      && new Date(Number(item.expiry)).toISOString().slice(0, 10) === expiry
      && item.instrument_key
      && Number.isFinite(Number(item.strike_price))
      && Number(item.strike_price) > 0
    ).sort((a, b) => Number(a.strike_price) - Number(b.strike_price)).slice(0, 500)
      .map((item) => ({
        instrumentKey: item.instrument_key,
        symbol: item.trading_symbol,
        side,
        strike: Number(item.strike_price),
        expiry,
        lotSize: Number(item.lot_size) || 1,
      }));
    return sendJson(response, 200, { contracts, expiry, side, source: "Current Upstox instrument master" });
  }
  if (url.pathname === "/api/option-chain" && request.method === "GET") {
    if (!hasAppAccess(request, response)) return;
    const token = decryptToken(request);
    if (!token) return sendJson(response, 401, { error: "Connect Upstox before requesting an option chain." });
    const instrumentKey = url.searchParams.get("instrumentKey") ?? "";
    const authorized = await getAuthorizedKeys([instrumentKey]);
    if (authorized.length !== 1) return sendJson(response, 400, { error: "Underlying instrument key is not in the current Upstox instrument master." });
    const master = await fetchInstrumentMaster();
    const mcxUnderlying = master.some((item) => item.instrument_key === instrumentKey
      && item.segment === "MCX_FO" && item.instrument_type === "FUT");
    const mcxContracts = mcxUnderlying
      ? (await upstoxJson(`/v2/option/contract?${new URLSearchParams({ instrument_key: instrumentKey })}`, token)).data ?? []
      : [];
    const optionRows = mcxUnderlying
      ? mcxContracts.filter((item) => ["CE", "PE"].includes(item.instrument_type)
        && item.instrument_key && Number.isFinite(Number(item.strike_price))
        && Number(item.strike_price) > 0 && /^\d{4}-\d{2}-\d{2}$/.test(String(item.expiry))
        && Date.parse(`${item.expiry}T00:00:00Z`) > Date.now())
      : master.filter((item) => item.underlying_key === instrumentKey
        && ["NSE_FO", "BSE_FO"].includes(item.segment)
        && ["CE", "PE"].includes(item.instrument_type)
        && Number(item.expiry) > Date.now()
        && item.instrument_key
        && Number.isFinite(Number(item.strike_price))
        && Number(item.strike_price) > 0);
    const optionExpiry = (item) => mcxUnderlying
      ? String(item.expiry).slice(0, 10)
      : new Date(Number(item.expiry)).toISOString().slice(0, 10);
    const expiries = [...new Set(optionRows.map(optionExpiry))].sort();
    if (expiries.length === 0) {
      return sendJson(response, 404, { error: mcxUnderlying
        ? "No MCX option contracts for this commodity were found in the current Upstox instrument master."
        : "No active option expiries for this underlying were found in the Upstox instrument master." });
    }
    const requestedExpiry = url.searchParams.get("expiry");
    const expiry = requestedExpiry ?? expiries[0];
    if (!expiries.includes(expiry)) return sendJson(response, 400, { error: "Expiry date is not available for this underlying in the current Upstox instrument master." });

    if (mcxUnderlying) {
      const contracts = optionRows.filter((item) => optionExpiry(item) === expiry);
      const strikes = new Map();
      for (let offset = 0; offset < contracts.length; offset += 100) {
        const batch = contracts.slice(offset, offset + 100);
        const query = new URLSearchParams({ instrument_key: batch.map((item) => item.instrument_key).join(",") });
        const result = await upstoxJson(`/v3/market-quote/quotes?${query}`, token);
        const byKey = new Map(batch.map((item) => [item.instrument_key, item]));
        for (const [key, data] of Object.entries(result.data ?? {})) {
          const instrumentKeyForQuote = data.instrument_token ?? key.replace(":", "|");
          const contract = byKey.get(instrumentKeyForQuote);
          if (!contract) continue;
          const quote = parseQuote(instrumentKeyForQuote, data);
          if (!quote) continue;
          const strike = Number(contract.strike_price);
          const row = strikes.get(strike) ?? { strike, expiry, call: null, put: null };
          const depth = data.depth ?? {};
          const buy = Array.isArray(depth.buy) ? depth.buy[0] : null;
          const sell = Array.isArray(depth.sell) ? depth.sell[0] : null;
          const leg = {
            instrumentKey: instrumentKeyForQuote,
            ltp: quote.lastPrice,
            volume: quote.volume,
            oi: quote.openInterest,
            bid: finiteOrNull(buy?.price),
            bidQuantity: finiteOrNull(buy?.quantity),
            ask: finiteOrNull(sell?.price),
            askQuantity: finiteOrNull(sell?.quantity),
            delta: null, gamma: null, theta: null, vega: null, iv: null,
          };
          if (contract.instrument_type === "CE") row.call = leg;
          else row.put = leg;
          strikes.set(strike, row);
        }
      }
      return sendJson(response, 200, {
        strikes: [...strikes.values()].sort((left, right) => left.strike - right.strike),
        expiry, expiries,
        source: "Upstox MCX option contracts + individual market quotes (Greeks not supplied by this route)",
      });
    }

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
    return sendJson(response, 200, { strikes, expiry, expiries, source: "Upstox NSE/BSE option chain API" });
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

function isPaperPosition(value) {
  return Boolean(value && typeof value === "object"
    && typeof value.instrumentKey === "string" && value.instrumentKey.length <= 200
    && typeof value.symbol === "string" && value.symbol.length <= 80
    && value.side === "LONG"
    && ["entry", "stop", "target", "risk"].every((key) => Number.isFinite(value[key]) && value[key] >= 0)
    && Number.isSafeInteger(value.quantity) && value.quantity > 0
    && typeof value.automatic === "boolean"
    && Number.isSafeInteger(value.openedAt) && value.openedAt > 0);
}
function isClosedPaperTrade(value) {
  return isPaperPosition(value)
    && Number.isFinite(value.exit) && value.exit >= 0
    && Number.isFinite(value.pnl)
    && Number.isSafeInteger(value.closedAt) && value.closedAt > 0
    && ["manual", "stop", "target", "day-reset"].includes(value.reason);
}
function isPaperTradingState(value) {
  return Boolean(value && typeof value === "object"
    && typeof value.tradeDate === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value.tradeDate)
    && Array.isArray(value.positions) && value.positions.length <= 500
    && value.positions.every(isPaperPosition)
    && Number.isFinite(value.realizedLoss) && value.realizedLoss >= 0
    && Array.isArray(value.history) && value.history.length <= 5000
    && value.history.every(isClosedPaperTrade));
}

function isAllowedOrigin(request) {
  const origin = request.headers.origin;
  if (!origin) return false;
  const configured = [
    process.env.APP_BASE_URL,
    ...(process.env.ALLOWED_ORIGINS ?? "").split(","),
  ].map((value) => value?.trim().replace(/\/+$/, "")).filter(Boolean);
  if (configured.includes(origin)) return true;
  const host = request.headers["x-forwarded-host"] ?? request.headers.host;
  const scheme = request.headers["x-forwarded-proto"]?.split(",")[0]?.trim()
    ?? (production ? "https" : "http");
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
      if (["POST", "PUT", "PATCH", "DELETE"].includes(request.method)
        && url.pathname !== "/api/internal/daily-login-codes"
        && !isAllowedOrigin(request)) {
        return sendJson(response, 403, { error: "Request origin is not allowed." });
      }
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
server.on("upgrade", async (request, socket, head) => {
  const url = new URL(request.url ?? "/", `http://${request.headers.host ?? "localhost"}`);
  const session = getAppSession(request);
  if (url.pathname !== "/ws" || !isAllowedOrigin(request) || !session || !decryptToken(request)) {
    socket.write("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
    socket.destroy();
    return;
  }
  if (session.role === "user") {
    const activeUser = await accessRef(session.uid).get().catch(() => null);
    if (!activeUser?.exists || activeUser.get("status") !== "approved") {
      socket.write("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }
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
    keys: new Set(),
    stream: null,
  };
  const sessionExpiryTimer = setTimeout(
    () => socket.close(1008, "Account session expired"),
    Math.max(0, session.expiresAt - Date.now()),
  );
  marketClients.add(client);
  marketStreamManager.attach(client, token);
  sendToClient(socket, { type: "status", status: marketStreamManager.getStatus(client) });
  socket.on("message", async (message) => {
    try {
      const requestMessage = JSON.parse(message.toString("utf8"));
      if (requestMessage.type === "subscribe") {
        const keys = await validateClientKeys(requestMessage.keys);
        marketStreamManager.setSubscriptions(client, keys);
        sendToClient(socket, { type: "subscribed", keys });
      } else if (requestMessage.type === "unsubscribe") {
        marketStreamManager.setSubscriptions(client, []);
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
    marketStreamManager.detach(client);
  });
  socket.on("error", (error) => console.error("Browser market socket error:", error.message));
});

const heartbeat = setInterval(() => {
  for (const client of webSocketServer.clients) {
    if (client.readyState === WebSocket.OPEN) client.ping();
  }
}, 25_000);

server.listen(port, "0.0.0.0", () => {
  console.log(`Chayas server listening on 0.0.0.0:${port}`);
});

function shutdown() {
  clearInterval(heartbeat);
  marketStreamManager.stopAll();
  webSocketServer.close();
  server.close(() => process.exit(0));
}

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
