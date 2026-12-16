# NSE/BSE market-data adapter

A provider-neutral, **read-only** adapter for Indian cash-market instruments. It implements OpenCharts' existing `MarketDataSource` contract and does not modify the terminal, order gateway, or paper-trading engine.

## Important provider boundary

This adapter does **not** scrape undocumented NSE/BSE website endpoints or claim that exchange websites provide an authorized live feed. Configure `baseUrl` to a market-data gateway for which you have the appropriate NSE/BSE redistribution and usage rights. The gateway can be your broker, licensed data vendor, or JJ's own server-side relay.

Do not put privileged vendor API secrets in a public `VITE_*` browser variable. Prefer a same-origin backend proxy that holds credentials server-side.

## Gateway contract

The adapter requests:

```http
GET {baseUrl}/candles?exchange=NSE&symbol=RELIANCE&timeframe=1d&limit=500&from=<epoch-ms>&to=<epoch-ms>
GET {baseUrl}/quote?exchange=NSE&symbol=RELIANCE
```

Candles may be returned as an array or as `{ "candles": [...] }` / `{ "data": [...] }`:

```json
{
  "candles": [
    {
      "timestamp": "2026-12-15T09:15:00+05:30",
      "open": 1500.0,
      "high": 1510.0,
      "low": 1495.0,
      "close": 1505.0,
      "volume": 123456
    }
  ]
}
```

The optional quote endpoint returns `{ "bid": 1504.9, "ask": 1505.1, "timestamp": 1797306300000 }`. Quotes require a real top-of-book feed; do not map last-traded price into bid/ask.

Optional WebSocket frames have this shape:

```json
{
  "type": "tick",
  "exchange": "NSE",
  "symbol": "RELIANCE",
  "bid": 1504.9,
  "ask": 1505.1,
  "timestamp": 1797306300000
}
```

## Configure

```ts
import { createIndiaMarketData } from "./examples/india-marketdata-adapter/india-marketdata-adapter";

const marketData = createIndiaMarketData({
  baseUrl: "/market-data",
  candlesPath: "candles",
  quotePath: "quote",
  websocketUrl: "wss://your-authorized-gateway.example/ws",
  feedQuality: "DELAYED", // set only from the provider entitlement/configuration
  instruments: [
    { exchange: "NSE", symbol: "RELIANCE", isin: "INE002A01018", tickSize: 0.05 },
    { exchange: "BSE", symbol: "500325", isin: "INE002A01018", tickSize: 0.05 },
  ],
});

const adapter = { name: "india-market-data", marketData };
// Pass adapter to <OpenChartsProvider adapter={adapter}>.
```

Chart symbols are exchange-qualified (`NSE:RELIANCE`, `BSE:500325`) to avoid collisions. ISIN is retained in the instrument configuration for cross-listing identity, but NSE and BSE listings remain distinct chart instruments.

## Data integrity and limits

- OpenCharts candle times are epoch **seconds**; numeric provider timestamps are interpreted as seconds below 1e11 and milliseconds above it. ISO timestamps are parsed with their timezone offset.
- `fromMs` is inclusive and `toMs` is exclusive. Results are sorted oldest-first and duplicate timestamps are removed.
- Invalid timestamps, non-finite OHLCV, impossible OHLC relationships and negative volume are rejected.
- `feedQuality` is explicit configuration metadata (`LIVE`, `DELAYED`, `EOD`, `UNKNOWN`); it is not inferred from response speed. The current OpenCharts chart contract has no first-class quality badge, so JJ should retain this metadata in its gateway/report layer.
- Corporate-action adjusted versus raw candles must be explicitly selected/labelled by the upstream gateway. This adapter does not silently adjust prices.
- No market depth, institutional-flow, order-placement, or execution features are fabricated or enabled here.
- NSE/BSE sessions, holidays, special sessions and symbol masters should come from a maintained provider instrument master/calendar, not hardcoded assumptions.
