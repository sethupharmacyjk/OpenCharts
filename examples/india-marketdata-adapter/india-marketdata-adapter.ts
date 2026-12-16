import type {
  CandleRequest,
  ConnectionState,
  MarketDataSource,
  MarketEvent,
  Quote,
  Unsubscribe,
} from "../../src/adapter/types.ts";
import type { Candle, Symbol } from "../../src/services/schemas.ts";

/**
 * Provider-neutral NSE/BSE adapter.
 *
 * This module deliberately does not call undocumented NSE/BSE website
 * endpoints. Point it at a licensed/authorized market-data gateway that
 * exposes the small REST/WebSocket contract documented in README.md.
 */

export type IndianExchange = "NSE" | "BSE";
export type FeedQuality = "LIVE" | "DELAYED" | "EOD" | "UNKNOWN";

export interface IndiaInstrument {
  exchange: IndianExchange;
  symbol: string;
  isin?: string;
  displayName?: string;
  tickSize: number;
  active?: boolean;
}

export interface IndiaMarketDataOptions {
  baseUrl: string;
  instruments: IndiaInstrument[];
  /** REST paths relative to baseUrl. */
  candlesPath?: string;
  quotePath?: string;
  /** Optional authorized provider WebSocket URL. */
  websocketUrl?: string;
  /** Provider entitlement label; this is metadata, not inferred. */
  feedQuality: FeedQuality;
  /** Optional server-side API token. Never place a privileged secret in a public browser build. */
  headers?: Record<string, string>;
  fetchImpl?: typeof fetch;
  webSocketImpl?: typeof WebSocket;
  maxBarsPerRequest?: number;
}

export interface IndiaCandlePayload {
  timestamp: number | string;
  open: number | string;
  high: number | string;
  low: number | string;
  close: number | string;
  volume?: number | string | null;
}

export interface IndiaQuotePayload {
  bid: number | string;
  ask: number | string;
  timestamp?: number | string;
}

const TIMEFRAMES = new Set(["1m", "5m", "15m", "30m", "1h", "4h", "1d", "1w"]);
const DEFAULT_MAX_BARS = 1000;

export function indiaSymbolKey(exchange: IndianExchange, symbol: string): string {
  return `${exchange}:${symbol.toUpperCase()}`;
}

export function parseIndiaSymbol(value: string): { exchange: IndianExchange; symbol: string } | null {
  const match = /^(NSE|BSE):([A-Z0-9&._-]+)$/i.exec(value.trim());
  if (!match) return null;
  return { exchange: match[1]!.toUpperCase() as IndianExchange, symbol: match[2]!.toUpperCase() };
}

/** Accept ISO strings or numeric epoch values; return OpenCharts epoch seconds. */
export function timestampToSeconds(value: number | string): number {
  const numeric = typeof value === "number" ? value : Number(value);
  const ms = Number.isFinite(numeric)
    ? (numeric > 1e11 ? numeric : numeric * 1000)
    : Date.parse(String(value));
  if (!Number.isFinite(ms) || ms <= 0) throw new Error(`Invalid market-data timestamp: ${value}`);
  return Math.floor(ms / 1000);
}

function finite(value: number | string | null | undefined, field: string): number {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) throw new Error(`Invalid ${field} in India market-data response`);
  return parsed;
}

export function indiaPayloadToCandle(payload: IndiaCandlePayload): Candle {
  const candle: Candle = {
    time: timestampToSeconds(payload.timestamp),
    open: finite(payload.open, "open"),
    high: finite(payload.high, "high"),
    low: finite(payload.low, "low"),
    close: finite(payload.close, "close"),
    volume: finite(payload.volume ?? 0, "volume"),
  };
  if (candle.high < candle.low || candle.high < Math.max(candle.open, candle.close) ||
      candle.low > Math.min(candle.open, candle.close) || candle.volume < 0) {
    throw new Error("Invalid OHLCV relationship in India market-data response");
  }
  return candle;
}

function instrumentToSymbol(instrument: IndiaInstrument): Symbol {
  return {
    id: `${instrument.exchange}-${instrument.symbol.toUpperCase()}`,
    name: indiaSymbolKey(instrument.exchange, instrument.symbol),
    displayName: instrument.displayName ?? instrument.symbol.toUpperCase(),
    category: "EQUITIES",
    contractSize: 1,
    tickSize: instrument.tickSize,
    tickValue: instrument.tickSize,
    marginPercent: 100,
    maxLeverage: 1,
    commission: 0,
    swapLong: 0,
    swapShort: 0,
    tradingHoursStart: "09:15",
    tradingHoursEnd: "15:30",
    isActive: instrument.active !== false,
  };
}

function buildUrl(baseUrl: string, path: string, params: Record<string, string>): string {
  const url = new URL(path, baseUrl.endsWith("/") ? baseUrl : `${baseUrl}/`);
  for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
  return url.toString();
}

function unwrapArray(payload: unknown): IndiaCandlePayload[] {
  if (Array.isArray(payload)) return payload as IndiaCandlePayload[];
  if (payload && typeof payload === "object") {
    const object = payload as { candles?: unknown; data?: unknown };
    if (Array.isArray(object.candles)) return object.candles as IndiaCandlePayload[];
    if (Array.isArray(object.data)) return object.data as IndiaCandlePayload[];
  }
  throw new Error("Market-data gateway response must contain a candles array");
}

export function createIndiaMarketData(options: IndiaMarketDataOptions): MarketDataSource & {
  readonly feedQuality: FeedQuality;
} {
  if (!options.baseUrl) throw new Error("India market-data baseUrl is required");
  if (!options.instruments.length) throw new Error("Configure at least one NSE/BSE instrument");
  for (const item of options.instruments) {
    if (!(item.tickSize > 0) || !Number.isFinite(item.tickSize)) {
      throw new Error(`Invalid tickSize for ${item.exchange}:${item.symbol}`);
    }
  }

  const fetchImpl = options.fetchImpl ?? fetch;
  const SocketImpl = options.webSocketImpl ?? (typeof WebSocket !== "undefined" ? WebSocket : undefined);
  const maxBars = Math.max(1, Math.min(5000, Math.floor(options.maxBarsPerRequest ?? DEFAULT_MAX_BARS)));
  const byName = new Map(options.instruments.map((item) => [
    indiaSymbolKey(item.exchange, item.symbol),
    item,
  ]));
  const handlers = new Set<(event: MarketEvent) => void>();
  const stateHandlers = new Set<(state: ConnectionState) => void>();
  let state: ConnectionState = "disconnected";
  let socket: WebSocket | null = null;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let reconnectAttempt = 0;
  let closedByUs = false;

  const setState = (next: ConnectionState) => {
    state = next;
    for (const listener of stateHandlers) listener(next);
  };
  const emit = (event: MarketEvent) => {
    for (const handler of handlers) handler(event);
  };
  const requestJson = async (url: string): Promise<unknown> => {
    const response = await fetchImpl(url, { headers: options.headers });
    if (!response.ok) {
      throw new Error(`India market-data gateway failed: ${response.status} ${response.statusText}`);
    }
    return response.json();
  };

  const openSocket = () => {
    if (!options.websocketUrl || !SocketImpl || closedByUs) return;
    setState(reconnectAttempt === 0 ? "connecting" : "reconnecting");
    socket = new SocketImpl(options.websocketUrl);
    socket.onopen = () => {
      reconnectAttempt = 0;
      setState("connected");
    };
    socket.onmessage = (message: MessageEvent) => {
      try {
        const payload = JSON.parse(String(message.data)) as {
          type?: string; exchange?: IndianExchange; symbol?: string;
          bid?: number | string; ask?: number | string; timestamp?: number | string;
        };
        if (payload.type !== "tick" || !payload.exchange || !payload.symbol ||
            payload.bid == null || payload.ask == null) return;
        const name = indiaSymbolKey(payload.exchange, payload.symbol);
        if (!byName.has(name)) return;
        const bid = finite(payload.bid, "bid");
        const ask = finite(payload.ask, "ask");
        if (bid < 0 || ask < bid) return;
        emit({
          type: "tick", symbol: name, bid, ask,
          timestamp: payload.timestamp == null ? Date.now() : timestampToSeconds(payload.timestamp) * 1000,
        });
      } catch {
        // Ignore malformed provider frames; preserve the connection.
      }
    };
    socket.onclose = () => {
      socket = null;
      if (closedByUs) { setState("disconnected"); return; }
      setState("reconnecting");
      const delay = Math.min(30_000, 1000 * 2 ** reconnectAttempt);
      reconnectAttempt += 1;
      reconnectTimer = setTimeout(openSocket, delay);
    };
    socket.onerror = () => {
      // onclose owns reconnect handling.
    };
  };

  return {
    feedQuality: options.feedQuality,
    getSymbols: async () => options.instruments.map(instrumentToSymbol),
    getCandles: async (request: CandleRequest): Promise<Candle[]> => {
      const parsed = parseIndiaSymbol(request.symbol);
      if (!parsed || !byName.has(indiaSymbolKey(parsed.exchange, parsed.symbol))) return [];
      if (!TIMEFRAMES.has(request.timeframe)) throw new Error(`Unsupported timeframe: ${request.timeframe}`);
      const params: Record<string, string> = {
        exchange: parsed.exchange,
        symbol: parsed.symbol,
        timeframe: request.timeframe,
        limit: String(Math.min(maxBars, Math.max(1, Math.floor(request.limit ?? 500)))),
      };
      if (request.fromMs != null) params.from = String(Math.floor(request.fromMs));
      if (request.toMs != null) params.to = String(Math.floor(request.toMs));
      const payload = await requestJson(buildUrl(options.baseUrl, options.candlesPath ?? "candles", params));
      const candles = unwrapArray(payload).map(indiaPayloadToCandle);
      const unique = new Map<number, Candle>();
      for (const candle of candles) {
        const ms = candle.time * 1000;
        if (request.fromMs != null && ms < request.fromMs) continue;
        if (request.toMs != null && ms >= request.toMs) continue;
        unique.set(candle.time, candle);
      }
      return [...unique.values()].sort((a, b) => a.time - b.time)
        .slice(-Math.min(maxBars, Math.max(1, Math.floor(request.limit ?? maxBars))));
    },
    getQuote: async (symbol: string): Promise<Quote | null> => {
      if (!options.quotePath) return null;
      const parsed = parseIndiaSymbol(symbol);
      if (!parsed || !byName.has(indiaSymbolKey(parsed.exchange, parsed.symbol))) return null;
      const payload = await requestJson(buildUrl(options.baseUrl, options.quotePath, {
        exchange: parsed.exchange, symbol: parsed.symbol,
      })) as IndiaQuotePayload;
      const bid = finite(payload.bid, "bid");
      const ask = finite(payload.ask, "ask");
      if (bid < 0 || ask < bid) throw new Error("Invalid bid/ask in India market-data response");
      return {
        symbol,
        bid,
        ask,
        timestamp: payload.timestamp == null ? Date.now() : timestampToSeconds(payload.timestamp) * 1000,
      };
    },
    subscribe: (handler) => {
      handlers.add(handler);
      return () => handlers.delete(handler);
    },
    connect: () => {
      if (!options.websocketUrl) { setState("disconnected"); return; }
      if (socket || state === "connecting" || state === "connected") return;
      closedByUs = false;
      openSocket();
    },
    disconnect: () => {
      closedByUs = true;
      if (reconnectTimer) clearTimeout(reconnectTimer);
      reconnectTimer = null;
      socket?.close();
      socket = null;
      setState("disconnected");
    },
    getConnectionState: () => state,
    onConnectionChange: (listener) => {
      stateHandlers.add(listener);
      listener(state);
      return () => stateHandlers.delete(listener);
    },
  };
}
