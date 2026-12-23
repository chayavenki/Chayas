const API_URL = "https://www.alphavantage.co/query";
const SYMBOL_PATTERN = /^[A-Z0-9][A-Z0-9.-]{0,24}\.BSE$/;

export class AlphaVantageDailyProvider {
  constructor({
    apiKey = process.env.ALPHA_VANTAGE_API_KEY,
    fetchImpl = fetch,
    now = () => Date.now(),
    cacheTtlMs = 6 * 60 * 60 * 1000,
    dailyRequestLimit = 20,
  } = {}) {
    this.apiKey = apiKey;
    this.fetchImpl = fetchImpl;
    this.now = now;
    this.cacheTtlMs = cacheTtlMs;
    this.dailyRequestLimit = dailyRequestLimit;
    this.cache = new Map();
    this.requestDay = "";
    this.requestCount = 0;
  }

  async getDailyCandles(symbol) {
    if (!SYMBOL_PATTERN.test(symbol)) {
      const error = new Error("Only explicitly mapped BSE symbols ending in .BSE are supported.");
      error.status = 400;
      throw error;
    }
    if (!this.apiKey) {
      const error = new Error("Public daily history is not configured. Set ALPHA_VANTAGE_API_KEY on the server.");
      error.status = 503;
      throw error;
    }

    const cached = this.cache.get(symbol);
    if (cached && this.now() - cached.cachedAt < this.cacheTtlMs) {
      return { ...cached.value, cache: "hit" };
    }

    const day = new Date(this.now()).toISOString().slice(0, 10);
    if (this.requestDay !== day) {
      this.requestDay = day;
      this.requestCount = 0;
    }
    if (this.requestCount >= this.dailyRequestLimit) {
      const error = new Error("Public daily-history request budget reached for today. Try again tomorrow.");
      error.status = 429;
      throw error;
    }

    const requestUrl = new URL(API_URL);
    requestUrl.searchParams.set("function", "TIME_SERIES_DAILY");
    requestUrl.searchParams.set("symbol", symbol);
    requestUrl.searchParams.set("outputsize", "compact");
    requestUrl.searchParams.set("apikey", this.apiKey);

    this.requestCount += 1;
    const response = await this.fetchImpl(requestUrl, { signal: AbortSignal.timeout(15_000) });
    if (!response.ok) {
      const error = new Error(`Public market-data provider returned HTTP ${response.status}.`);
      error.status = 502;
      throw error;
    }
    const payload = await response.json();
    const providerMessage = payload.Note ?? payload.Information ?? payload["Error Message"];
    if (providerMessage) {
      const error = new Error(String(providerMessage).slice(0, 240));
      error.status = /rate|frequency|limit/i.test(providerMessage) ? 429 : 502;
      throw error;
    }
    const series = payload["Time Series (Daily)"];
    if (!series || typeof series !== "object" || Array.isArray(series)) {
      const error = new Error("Public provider returned no daily candle series for this symbol.");
      error.status = 404;
      throw error;
    }

    const candles = Object.entries(series).map(([date, row]) => {
      const time = Date.parse(`${date}T00:00:00.000Z`);
      const open = Number(row["1. open"]);
      const high = Number(row["2. high"]);
      const low = Number(row["3. low"]);
      const close = Number(row["4. close"]);
      const volume = Number(row["5. volume"]);
      if (!Number.isFinite(time) || ![open, high, low, close, volume].every(Number.isFinite)
        || open <= 0 || high <= 0 || low <= 0 || close <= 0 || volume < 0
        || high < Math.max(open, close, low) || low > Math.min(open, close, high)) return null;
      return { time, open, high, low, close, volume, oi: 0 };
    }).filter(Boolean).sort((a, b) => a.time - b.time);

    if (candles.length === 0) {
      const error = new Error("Public provider returned no valid daily candles.");
      error.status = 502;
      throw error;
    }

    const value = {
      candles,
      source: "Alpha Vantage",
      sourceSymbol: symbol,
      interval: "1D",
      latency: "end-of-day historical",
      receivedAt: this.now(),
      providerUpdatedAt: null,
    };
    this.cache.set(symbol, { cachedAt: this.now(), value });
    return { ...value, cache: "miss" };
  }
}

export const alphaVantageDailyProvider = new AlphaVantageDailyProvider();
