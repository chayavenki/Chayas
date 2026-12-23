# Public market-data sources for Chayas

## Requirement

Do not add a provider that requires the user to obtain, pay for, or configure a separate API/AI key. Do not scrape exchange web pages or undocumented endpoints. Keep any new source isolated from paper-trading decisions until its accuracy, latency and permitted use are verified.

## Current supported source

- **Upstox** remains the existing authenticated source for live quotes, candles, option chains and related market data. It requires the user's Upstox connection.
- No replacement price-feed provider is currently integrated. If Upstox is not connected, Chayas must show data as unavailable rather than inventing or silently substituting a quote.

## No-key public source reviewed: NSE MCP

NSE's official MCP page documents two public servers:
- `nse-bhavcopy`: end-of-day OHLCV and historical data for listed equities.
- `cm-market`: near-real-time cash-market information delayed by approximately 1–3 minutes.

NSE states that no account or API key is required. However, its page also says the service is for information and learning, not real-time trading or commercial products. It provides no tick-by-tick or order-book data. Therefore, this is **not approved as a Chayas trading feed or as an input to automatic paper-trading gates**. It may be considered for a separate, clearly labelled educational/research view only if the applicable NSE terms permit that use.

Official details: https://www.nseindia.in/nse-mcp

## Other sources reviewed

- **NSE licensed data products:** official delayed snapshots and real-time products have defined delivery, entitlement and pricing conditions. They are not an unrestricted no-key API.
  https://www.nse.in/static/market-data/real-time-data-subscription
- **BSE Self Data Feed:** requires registration/KYC, selecting a data plan and agreeing to its terms; trial access is available for selected feeds. This does not meet the no-setup requirement for a production feed.
  https://marketdata.bseindia.com/
- **BSE market-data products:** delayed, real-time, EOD and historical products are subject to the applicable product terms and tariffs.
  https://www.bseindia.com/downloads1/Information_Products_Pricing_Sheet.pdf
- **Public regulatory disclosures:** data made public under regulatory reporting requirements can be useful for announcements, filings and corporate actions, but it is not a substitute for a live price, option-chain, OI, Greeks or depth feed. Keep disclosure timestamps and source links.

## Data safety rules

- Never pass delayed or end-of-day data into the five-second model, intraday entry gate, options selector or live-trading logic.
- Never merge different providers' candles into one series without explicit source labels and validation.
- Never fill missing ticks, infer OI/Greeks, or label stale data as live.
- Keep paper trading separate from any live broker execution. No live orders are introduced.
- Any future provider must be checked for authentication requirements, latency, instrument coverage, quotas, redistribution rights and terms of use before implementation.

## Removed keyed provider

The Alpha Vantage adapter, server endpoint, dashboard chart connection, tests and environment setting were removed because using it required a separate API key. No Alpha Vantage key is needed or expected.
