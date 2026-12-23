import { parsePhoneNumberFromString } from "libphonenumber-js";

export const ADMIN_EMAIL = "venki.chaya@gmail.com";
export const ADMIN_PHONE = "+919966691023";
export const INDIA_UTC_OFFSET_MS = 330 * 60 * 1000;

export function normalizePhoneNumber(value, defaultCountry = "IN") {
  if (typeof value !== "string") return null;
  const parsed = parsePhoneNumberFromString(value, defaultCountry);
  return parsed?.isValid() ? parsed.number : null;
}

export function isAdminIdentity(identity) {
  const emailMatches = identity?.email_verified === true
    && typeof identity.email === "string"
    && identity.email.toLowerCase() === ADMIN_EMAIL;
  return emailMatches || identity?.phone_number === ADMIN_PHONE;
}

export function isFourDigitLoginCode(value) {
  return typeof value === "string" && /^\\d{4}$/.test(value);
}

export function hasConfiguredPin(record) {
  return typeof record?.pinSalt === "string"
    && record.pinSalt.length > 0
    && typeof record.pinHash === "string"
    && record.pinHash.length > 0;
}

export function indiaDateKey(now = Date.now()) {
  const indiaTime = new Date(now + INDIA_UTC_OFFSET_MS);
  const year = indiaTime.getUTCFullYear();
  const month = String(indiaTime.getUTCMonth() + 1).padStart(2, "0");
  const day = String(indiaTime.getUTCDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

export function nextIndiaMidnight(now = Date.now()) {
  const indiaTime = new Date(now + INDIA_UTC_OFFSET_MS);
  const nextDayUtc = Date.UTC(
    indiaTime.getUTCFullYear(),
    indiaTime.getUTCMonth(),
    indiaTime.getUTCDate() + 1,
  );
  return nextDayUtc - INDIA_UTC_OFFSET_MS;
}

export function isUsDaylightSavingTime(now = Date.now()) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York",
    timeZoneName: "short",
  }).formatToParts(new Date(now));
  return parts.find((part) => part.type === "timeZoneName")?.value === "EDT";
}

// MCX's evening session closes at 11:30 PM IST in US standard time and
// 11:55 PM IST while US daylight saving time is in effect.
export function nextIndiaCommodityMarketClose(now = Date.now()) {
  const indiaTime = new Date(now + INDIA_UTC_OFFSET_MS);
  const year = indiaTime.getUTCFullYear();
  const month = indiaTime.getUTCMonth();
  const day = indiaTime.getUTCDate();
  const daylightSaving = isUsDaylightSavingTime(now);
  const closeHourUtc = 18;
  const closeMinuteUtc = daylightSaving ? 25 : 0;
  let close = Date.UTC(year, month, day, closeHourUtc, closeMinuteUtc);
  if (now >= close) close = Date.UTC(year, month, day + 1, closeHourUtc, closeMinuteUtc);
  return close;
}

// Session duration is tied to the MCX close, not Firebase's one-hour ID-token
// lifetime. Firebase is verified at sign-in; this signed, HttpOnly app cookie
// remains authoritative until the daily market-close deadline.
export function sessionExpiry(now = Date.now()) {
  return nextIndiaCommodityMarketClose(now);
}
