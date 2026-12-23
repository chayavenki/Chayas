# Public market-data sources for Chayas

## Goal

Allow Chayas to obtain market reference data without requiring a user's personal brokerage OAuth session. A data API key may still be required; this is different from a brokerage account. Never describe a source as "open" merely because an endpoint can be reached without logging in.

## What is verified

| Source | Publicly documented capability | Important limitation | Chayas role |
|---|---|---|---|
| Alpha Vantage | Official API documents global daily OHLCV and includes an India BSE example such as `RELIANCE.BSE`. A free key is available. | Free service is limited to 25 requests/day for ordinary use. The documented BSE example is daily data, not a free live NSE/BSE feed. | First candidate for daily BSE history / research fallback only, after symbol-level verification. |
| NSE India | Officially offers 15-minute delayed snapshot files and real-time/snapshot data products. | Delayed snapshots are a defined data product with access and usage conditions; this is not an unrestricted anonymous JSON API. | Consider only after confirming the applicable licence and delivery terms. |
| BSE | Official information-products catalogue includes EOD, historical and market-data products. | Market-data products have tariff/licensing terms; public disclosure data is not the same as a free real-time quote feed. | EOD/reference data only where the specific dataset's terms permit the intended use. |
| Yahoo Finance / yfinance | Community library can retrieve Yahoo Finance data. | yfinance states it is unaffiliated with Yahoo and that Yahoo data access is intended for personal use. | Do not use as a production or multi-user feed. |

References:
- Alpha Vantage documentation: https://www.alphavantage.co/documentation/
- Alpha Vantage free-tier limits: https://www.alphavantage.co/support/
- NSE official real-time and 15-minute delayed data products: https://www.nse.in/static/market-data/real-time-data-subscription
- BSE Information Products tariff sheet: https://www.bseindia.com/downloads1/Information_Products_Pricing_Sheet.pdf
- yfinance usage notice: https://github.com/ranaroussi/yfinance

## Provider design

Implement provider adapters behind a common normalized schema. Each observation must preserve:
- provider ID and instrument symbol mapping;
- exchange and segment;
- data type (LTP, quote, OHLCV, option chain, OI, Greeks, depth);
- exchange/event timestamp and server receive timestamp;
- declared latency class (real-time, delayed, end-of-day, historical);
- currency, units and source response metadata.

Do not combine candles from different providers into one series unless the UI explicitly marks the source transition and the data has passed consistency checks. Never forward-fill missing ticks, infer option-chain values, or relabel EOD data as intraday.

## Capability policy

- Alpha Vantage daily history must not feed the current live tick model, five-second prediction, intraday entry gate, or CE/PE option selector.
- A daily-data source can support long-horizon charts and daily research/backtests only.
- NSE/BSE intraday snapshots, options-chain, OI, Greeks and depth remain disabled until a source's exact product, entitlement, and reuse/display terms are verified.
- Public regulatory disclosures (announcements, filings, corporate actions) may be ingested separately from price feeds and must retain their publication timestamps.
- Upstox remains an optional authenticated source until another source is actually integrated and tested. Do not remove existing Upstox behavior in this change.

## Rollout sequence

1. Add provider registry and capability metadata.
2. Add Alpha Vantage daily-history adapter using a server-only `ALPHA_VANTAGE_API_KEY`, a strict request budget/cache, and verified BSE symbol mappings.
3. Add a provider/source label and latency badge in the UI.
4. Add integration tests with mocked provider responses and malformed/rate-limited payloads.
5. Evaluate official exchange data products for intraday and derivatives only after confirming licensing, costs, and technical delivery details.
6. Only then consider automatic fallback, and only between sources that provide the same instrument, field, session and latency class.

## Safety and operational requirements

- API keys stay server-side in environment variables / Secret Manager.
- Never scrape exchange websites or undocumented endpoints as a substitute for a licensed feed.
- Respect provider quotas, caching rules, and redistribution/display terms.
- Fail closed on stale, malformed, mismatched or unlicensed data. The UI should say `Unavailable` rather than show a fabricated quote.
- Public-data research and paper trading remain separate from live execution. No live broker orders are introduced.
