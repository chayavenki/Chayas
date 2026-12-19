import test from "node:test";
import assert from "node:assert/strict";
import {
  ADMIN_EMAIL,
  ADMIN_PHONE,
  hasCurrentPin,
  indiaDateKey,
  isAdminIdentity,
  isFourDigitLoginCode,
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

test("login tokens are exactly four digits and PIN setup is valid for one IST day", () => {
  assert.equal(isFourDigitLoginCode("0000"), true);
  assert.equal(isFourDigitLoginCode("1234"), true);
  assert.equal(isFourDigitLoginCode("123"), false);
  assert.equal(isFourDigitLoginCode("12345"), false);
  assert.equal(isFourDigitLoginCode(1234), false);

  const today = "2026-12-20";
  assert.equal(hasCurrentPin({ pinSetDay: today, pinSalt: "salt", pinHash: "hash" }, today), true);
  assert.equal(hasCurrentPin({ pinSetDay: "2026-12-19", pinSalt: "salt", pinHash: "hash" }, today), false);
  assert.equal(hasCurrentPin({ pinSetDay: today, pinSalt: "salt" }, today), false);
});

test("IST date and midnight boundaries are calculated across UTC dates", () => {
  const beforeMidnightIst = Date.UTC(2026, 11, 19, 18, 29, 59);
  assert.equal(indiaDateKey(beforeMidnightIst), "2026-12-19");
  assert.equal(nextIndiaMidnight(beforeMidnightIst), Date.UTC(2026, 11, 19, 18, 30));
  assert.equal(indiaDateKey(Date.UTC(2026, 11, 19, 18, 30)), "2026-12-20");
});

test("session expiry is bounded by one hour, Firebase authentication age, and IST midnight", () => {
  const beforeMidnightIst = Date.UTC(2026, 11, 19, 18, 0);
  const expiresAt = sessionExpiry(beforeMidnightIst, beforeMidnightIst / 1000, beforeMidnightIst / 1000 + 3600);
  assert.equal(expiresAt, Date.UTC(2026, 11, 19, 18, 30));
  assert.equal(
    sessionExpiry(
      Date.UTC(2026, 11, 19, 17, 0),
      Date.UTC(2026, 11, 19, 16, 40) / 1000,
      Date.UTC(2026, 11, 19, 18, 0) / 1000,
    ),
    Date.UTC(2026, 11, 19, 17, 40),
  );
});
