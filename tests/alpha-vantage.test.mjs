import test from "node:test";
import assert from "node:assert/strict";
import { AlphaVantageDailyProvider } from "../server/alphaVantage.js";

const payload = {
  "Meta Data": { "2. Symbol": "RELIANCE.BSE" },
  "Time Series (Daily)": {
    "2026-12-23": { "1. open": "100", "2. high": "110", "3. low": "95", "4. close": "105", "5. volume": "1200" },
    "2026-12-22": { "1. open": "90", "2. high": "101", "3. low": "88", "4. close": "100", "5. volume": "900" },
  },
};

test("normalizes and chronologically sorts public daily candles and caches them", async () => {
  let calls = 0;
  const provider = new AlphaVantageDailyProvider({
    apiKey: "test-key",
    now: () => Date.parse("2026-12-24T00:00:00Z"),
    fetchImpl: async () => { calls += 1; return { ok: true, json: async () => payload }; },
  });
  const first = await provider.getDailyCandles("RELIANCE.BSE");
  const second = await provider.getDailyCandles("RELIANCE.BSE");
  assert.equal(first.source, "Alpha Vantage");
  assert.equal(first.latency, "end-of-day historical");
  assert.equal(first.candles.length, 2);
  assert.ok(first.candles[0].time < first.candles[1].time);
  assert.equal(first.cache, "miss");
  assert.equal(second.cache, "hit");
  assert.equal(calls, 1);
});

test("rejects non-BSE symbols and malformed provider candles", async () => {
  const provider = new AlphaVantageDailyProvider({
    apiKey: "test-key",
    fetchImpl: async () => ({ ok: true, json: async () => ({
      "Time Series (Daily)": {
        "2026-12-23": { "1. open": "10", "2. high": "8", "3. low": "9", "4. close": "11", "5. volume": "3" },
      },
    }) }),
  });
  await assert.rejects(provider.getDailyCandles("RELIANCE.NSE"), { status: 400 });
  await assert.rejects(provider.getDailyCandles("RELIANCE.BSE"), { status: 502 });
});

test("enforces a conservative per-day request budget", async () => {
  let now = Date.parse("2026-12-24T00:00:00Z");
  let calls = 0;
  const provider = new AlphaVantageDailyProvider({
    apiKey: "test-key",
    now: () => now,
    cacheTtlMs: 0,
    dailyRequestLimit: 1,
    fetchImpl: async () => { calls += 1; return { ok: true, json: async () => payload }; },
  });
  await provider.getDailyCandles("RELIANCE.BSE");
  await assert.rejects(provider.getDailyCandles("TCS.BSE"), { status: 429 });
  now += 86_400_000;
  await provider.getDailyCandles("TCS.BSE");
  assert.equal(calls, 2);
});

test("returns a clear setup error when the API key is missing", async () => {
  const provider = new AlphaVantageDailyProvider({ apiKey: "" });
  await assert.rejects(provider.getDailyCandles("RELIANCE.BSE"), { status: 503 });
});
