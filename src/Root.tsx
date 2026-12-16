import { lazy, Suspense, useEffect, useState } from "react";
import { createDemoAdapter } from "./adapter/demo.ts";
import { OpenChartsProvider } from "./adapter/provider.tsx";
import type { OpenChartsAdapter } from "./adapter/types.ts";
import { chooseAdapter } from "./adapterChoice.ts";
import { Terminal } from "./terminal/Terminal.tsx";

/**
 * The hosted app's root.
 *
 * Deliberately what an integrator would write: install an adapter, render the
 * terminal. Everything else — query cache, market-data stream, notifications,
 * error boundary — comes from <OpenChartsProvider>.
 *
 * Which backend runs is chosen at build time:
 *  - hyperliquid: the Hyperliquid broker.
 *  - binance / okx: live-market-data examples with paper trading.
 *  - india: read-only NSE/BSE market data from an authorized JJ/provider gateway.
 *  - demo, or nothing configured: bundled demo data.
 *
 * Live adapters are loaded lazily, so none reaches the default demo bundle.
 */

const choice = chooseAdapter(import.meta.env);

const HyperliquidApp = lazy(() => import("./hyperliquid/ui/HyperliquidApp.tsx"));

function Loading() {
  return (
    <div className="flex h-full w-full items-center justify-center text-xs text-muted-foreground">
      Loading…
    </div>
  );
}

/** The live examples, each loaded only when chosen. */
const LIVE_EXAMPLES: Partial<Record<typeof choice, () => Promise<OpenChartsAdapter>>> = {
  binance: () =>
    import("../examples/binance-adapter/binance-adapter.ts").then((m) => m.createBinancePaperAdapter()),
  okx: () => import("../examples/okx-adapter/okx-adapter.ts").then((m) => m.createOkxPaperAdapter()),
  india: async () => {
    const baseUrl = import.meta.env.VITE_MARKET_DATA_BASE_URL?.trim();
    const rawInstruments = import.meta.env.VITE_MARKET_DATA_INSTRUMENTS?.trim();
    if (!baseUrl || !rawInstruments) {
      throw new Error(
        "India adapter requires VITE_MARKET_DATA_BASE_URL and VITE_MARKET_DATA_INSTRUMENTS. See examples/india-marketdata-adapter/README.md.",
      );
    }
    const instruments = JSON.parse(rawInstruments) as import("../examples/india-marketdata-adapter/india-marketdata-adapter.ts").IndiaInstrument[];
    const { createIndiaMarketData } = await import("../examples/india-marketdata-adapter/india-marketdata-adapter.ts");
    const feedQuality = import.meta.env.VITE_MARKET_DATA_QUALITY ?? "UNKNOWN";
    if (!["LIVE", "DELAYED", "EOD", "UNKNOWN"].includes(feedQuality)) {
      throw new Error("VITE_MARKET_DATA_QUALITY must be LIVE, DELAYED, EOD or UNKNOWN.");
    }
    return {
      name: "india-nse-bse-read-only",
      marketData: createIndiaMarketData({
        baseUrl,
        instruments,
        feedQuality: feedQuality as "LIVE" | "DELAYED" | "EOD" | "UNKNOWN",
        candlesPath: import.meta.env.VITE_MARKET_DATA_CANDLES_PATH || "candles",
        quotePath: import.meta.env.VITE_MARKET_DATA_QUOTE_PATH || undefined,
        websocketUrl: import.meta.env.VITE_MARKET_DATA_WEBSOCKET_URL || undefined,
      }),
    };
  },
};

function LiveExampleOrDemo() {
  const loadExample = LIVE_EXAMPLES[choice];
  const [adapter, setAdapter] = useState<OpenChartsAdapter | null>(() =>
    loadExample ? null : createDemoAdapter(),
  );

  useEffect(() => {
    if (!loadExample) return;
    loadExample()
      .then(setAdapter)
      .catch((err: unknown) => {
        console.error(`[opencharts] failed to load the ${choice} adapter; using the demo`, err);
        setAdapter(createDemoAdapter());
      });
  }, [loadExample]);

  if (!adapter) return <Loading />;
  return (
    <OpenChartsProvider adapter={adapter}>
      <Terminal />
    </OpenChartsProvider>
  );
}

export function Root() {
  if (choice === "hyperliquid") {
    return (
      <Suspense fallback={<Loading />}>
        <HyperliquidApp />
      </Suspense>
    );
  }
  return <LiveExampleOrDemo />;
}
