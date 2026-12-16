import { describe, expect, it, vi } from "vitest";
import {
  createIndiaMarketData,
  indiaPayloadToCandle,
  indiaSymbolKey,
  parseIndiaSymbol,
  timestampToSeconds,
} from "../../examples/india-marketdata-adapter/india-marketdata-adapter";

const instruments = [
  { exchange: "NSE" as const, symbol: "RELIANCE", isin: "INE002A01018", tickSize: 0.05 },
  { exchange: "BSE" as const, symbol: "500325", isin: "INE002A01018", tickSize: 0.05 },
];

describe("India instrument identity", () => {
  it("keeps NSE and BSE listings separate", () => {
    expect(indiaSymbolKey("NSE", "reliance")).toBe("NSE:RELIANCE");
    expect(indiaSymbolKey("BSE", "500325")).toBe("BSE:500325");
    expect(parseIndiaSymbol("nse:reliance")).toEqual({ exchange: "NSE", symbol: "RELIANCE" });
    expect(parseIndiaSymbol("RELIANCE")).toBeNull();
  });
});

describe("timestamp and candle normalization", () => {
  it("normalizes epoch milliseconds, seconds and ISO timestamps to seconds", () => {
    expect(timestampToSeconds(1_797_306_300_000)).toBe(1_797_306_300);
    expect(timestampToSeconds(1_797_306_300)).toBe(1_797_306_300);
    expect(timestampToSeconds("2026-12-15T09:15:00+05:30")).toBe(
      Math.floor(Date.parse("2026-12-15T09:15:00+05:30") / 1000),
    );
  });

  it("normalizes OHLCV and rejects impossible candles", () => {
    expect(indiaPayloadToCandle({
      timestamp: 1_797_306_300_000, open: "100", high: "105",
      low: "99", close: "103", volume: "2500",
    })).toEqual({
      time: 1_797_306_300, open: 100, high: 105, low: 99, close: 103, volume: 2500,
    });
    expect(() => indiaPayloadToCandle({
      timestamp: 1_797_306_300_000, open: 100, high: 98,
      low: 99, close: 101, volume: 10,
    })).toThrow(/OHLCV/);
  });
});

describe("NSE/BSE REST market data adapter", () => {
  it("maps instruments into distinct OpenCharts symbols", async () => {
    const source = createIndiaMarketData({
      baseUrl: "https://gateway.example/api",
      instruments,
      feedQuality: "EOD",
      fetchImpl: vi.fn() as unknown as typeof fetch,
    });
    const symbols = await source.getSymbols();
    expect(symbols.map((item) => item.name)).toEqual(["NSE:RELIANCE", "BSE:500325"]);
    expect(source.feedQuality).toBe("EOD");
  });

  it("honours limit and exclusive toMs, sorts and deduplicates candles", async () => {
    const fetchImpl = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ candles: [
        { timestamp: 1_797_306_360_000, open: 101, high: 103, low: 100, close: 102, volume: 20 },
        { timestamp: 1_797_306_300_000, open: 99, high: 102, low: 98, close: 101, volume: 10 },
        { timestamp: 1_797_306_300_000, open: 99, high: 102, low: 98, close: 101, volume: 10 },
      ] }),
    }) as unknown as typeof fetch;
    const source = createIndiaMarketData({ baseUrl: "https://gateway.example/api", instruments, feedQuality: "DELAYED", fetchImpl });
    const candles = await source.getCandles({
      symbol: "NSE:RELIANCE", timeframe: "1m", limit: 10, toMs: 1_797_306_350_000,
    });
    expect(candles).toHaveLength(1);
    expect(candles[0]!.time).toBe(1_797_306_300);
    expect(String(fetchImpl.mock.calls[0]![0])).toContain("exchange=NSE");
  });

  it("surfaces HTTP errors instead of silently returning empty data", async () => {
    const fetchImpl = vi.fn().mockResolvedValue({
      ok: false, status: 401, statusText: "Unauthorized",
    }) as unknown as typeof fetch;
    const source = createIndiaMarketData({ baseUrl: "https://gateway.example", instruments, feedQuality: "UNKNOWN", fetchImpl });
    await expect(source.getCandles({ symbol: "NSE:RELIANCE", timeframe: "1d" })).rejects.toThrow(/401/);
  });

  it("returns null for quotes when no entitled quote endpoint is configured", async () => {
    const source = createIndiaMarketData({
      baseUrl: "https://gateway.example", instruments, feedQuality: "UNKNOWN",
      fetchImpl: vi.fn() as unknown as typeof fetch,
    });
    await expect(source.getQuote!("NSE:RELIANCE")).resolves.toBeNull();
  });
});
