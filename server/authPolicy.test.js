import test from "node:test";
import assert from "node:assert/strict";
import {
  ADMIN_EMAIL,
  ADMIN_PHONE,
  hasConfiguredPin,
  indiaDateKey,
  isAdminIdentity,
  isFourDigitLoginCode,
  isUsDaylightSavingTime,
  nextIndiaCommodityMarketClose,
  nextIndiaMidnight,
  normalizePhoneNumber,
  sessionExpiry,
} from "./authPolicy.js";

test("phone normalization detects international regions and defaults national input to India", () => {
  assert.equal(normalizePhoneNumber("99666 91023"), ADMIN_PHONE);
  assert.equal(normalizePhoneNumber("+1 415 555 2671"), "+14155552671");
  assert.equal(normalizePhoneNumber("123"), null);
  assert.equal(normalizePhoneNumber("venki.chaya@gmail.com"), null);
});

test("admin access requires a verified email or the verified Firebase phone claim", () => {
  assert.equal(isAdminIdentity({ email: ADMIN_EMAIL, email_verified: true }), true);
  assert.equal(isAdminIdentity({ email: ADMIN_EMAIL.toUpperCase(), email_verified: true }), true);
  assert.equal(isAdminIdentity({ email: ADMIN_EMAIL, email_verified: false }), false);
  assert.equal(isAdminIdentity({ phone_number: ADMIN_PHONE }), true);
  assert.equal(isAdminIdentity({ email: "other@example.com", phone_number: "+919966691023" }), true);
});

test("login tokens are exactly four digits and configured PINs persist across days", () => {
  assert.equal(isFourDigitLoginCode("0000"), true);
  assert.equal(isFourDigitLoginCode("1234"), true);
  assert.equal(isFourDigitLoginCode("123"), false);
  assert.equal(isFourDigitLoginCode("12345"), false);
  assert.equal(isFourDigitLoginCode(1234), false);

  assert.equal(hasConfiguredPin({ pinSetDay: "2026-12-19", pinSalt: "salt", pinHash: "hash" }), true);
  assert.equal(hasConfiguredPin({ pinSetDay: "2026-12-20", pinSalt: "salt", pinHash: "hash" }), true);
  assert.equal(hasConfiguredPin({ pinSetDay: "2026-12-20", pinSalt: "salt" }), false);
});

test("IST date and midnight boundaries are calculated across UTC dates", () => {
  const beforeMidnightIst = Date.UTC(2026, 11, 19, 18, 29, 59);
  assert.equal(indiaDateKey(beforeMidnightIst), "2026-12-19");
  assert.equal(nextIndiaMidnight(beforeMidnightIst), Date.UTC(2026, 11, 19, 18, 30));
  assert.equal(indiaDateKey(Date.UTC(2026, 11, 19, 18, 30)), "2026-12-20");
});

test("session expiry follows the applicable MCX evening close, not one hour or Firebase token expiry", () => {
  // December is US standard time: 11:30 PM IST (18:00 UTC).
  const winterBeforeClose = Date.UTC(2026, 11, 19, 17, 0);
  assert.equal(isUsDaylightSavingTime(winterBeforeClose), false);
  assert.equal(sessionExpiry(winterBeforeClose, 0, 1), Date.UTC(2026, 11, 19, 18, 0));
  // After the close, the next daily close is used.
  assert.equal(nextIndiaCommodityMarketClose(Date.UTC(2026, 11, 19, 18, 1)), Date.UTC(2026, 11, 20, 18, 0));

  // July is US daylight time: 11:55 PM IST (18:25 UTC).
  const summerBeforeClose = Date.UTC(2026, 6, 19, 17, 0);
  assert.equal(isUsDaylightSavingTime(summerBeforeClose), true);
  assert.equal(sessionExpiry(summerBeforeClose), Date.UTC(2026, 6, 19, 18, 25));
});
