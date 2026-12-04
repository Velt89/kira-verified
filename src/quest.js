// Signal Hunt — Kira's quest. Real work: fetch live market data, produce a
// signal report, hash it as evidence. Primary + fallback public sources;
// the evidence records whichever source answered.
import { hashEvidence } from "./receipts.js";

function sanePrice(source, price) {
  if (!Number.isFinite(price) || price <= 0) throw new Error(`${source}: invalid price`);
  return price;
}
function saneChange(source, change) {
  if (change == null) return null;
  if (!Number.isFinite(change)) throw new Error(`${source}: invalid 24h change`);
  return change;
}

async function fetchBinance() {
  const res = await fetch("https://api.binance.com/api/v3/ticker/24hr?symbol=BTCUSDT", { signal: AbortSignal.timeout(8000) });
  if (!res.ok) throw new Error(`binance ${res.status}`);
  const d = await res.json();
  return {
    source: "binance",
    symbol: "BTCUSDT",
    price: sanePrice("binance", Number(d.lastPrice)),
    change24hPct: saneChange("binance", Number(d.priceChangePercent)),
    high24h: Number(d.highPrice),
    low24h: Number(d.lowPrice),
  };
}

async function fetchCoinGecko() {
  const res = await fetch("https://api.coingecko.com/api/v3/simple/price?ids=bitcoin&vs_currencies=usd&include_24hr_change=true", { signal: AbortSignal.timeout(8000) });
  if (!res.ok) throw new Error(`coingecko ${res.status}`);
  const d = await res.json();
  const change = d.bitcoin?.usd_24h_change;
  return {
    source: "coingecko",
    symbol: "BTC/USD",
    price: sanePrice("coingecko", Number(d.bitcoin?.usd)),
    change24hPct: saneChange("coingecko", change == null ? null : Number(change.toFixed(3))),
    high24h: null,
    low24h: null,
  };
}

export function signalFrom(market) {
  const c = market.change24hPct;
  const direction = c == null ? "neutral" : c > 1 ? "bullish" : c < -1 ? "bearish" : "neutral";
  const rangePct = market.high24h && market.low24h && market.price > 0 ? Number((((market.high24h - market.low24h) / market.price) * 100).toFixed(3)) : null;
  return {
    direction,
    confidence: c == null ? 0.5 : Math.min(0.95, Number((0.5 + Math.abs(c) / 20).toFixed(3))),
    rangePct,
    summary:
      c == null
        ? `BTC ${direction}: $${market.price.toLocaleString("en-US")} (24h change unavailable from source).`
        : `BTC ${direction}: ${c >= 0 ? "+" : ""}${c}% in 24h at $${market.price.toLocaleString("en-US")}${rangePct ? `, 24h range ${rangePct}%` : ""}.`,
  };
}

async function fetchKraken() {
  const res = await fetch("https://api.kraken.com/0/public/Ticker?pair=XBTUSD", { signal: AbortSignal.timeout(8000) });
  if (!res.ok) throw new Error(`kraken ${res.status}`);
  const d = await res.json();
  const t = d.result?.XXBTZUSD;
  if (!t) throw new Error("kraken: unexpected payload");
  const price = sanePrice("kraken", Number(t.c[0]));
  const open = Number(t.o);
  if (!Number.isFinite(open) || open <= 0) throw new Error("kraken: invalid open");
  return {
    source: "kraken",
    symbol: "BTC/USD",
    price,
    change24hPct: Number((((price - open) / open) * 100).toFixed(3)),
    high24h: Number(t.h[1]),
    low24h: Number(t.l[1]),
  };
}

async function fetchCoinbase() {
  // Exchange stats carry a real 24h open/high/low — the spot endpoint does
  // not, and fabricating a 0% change would misstate the signal.
  const res = await fetch("https://api.exchange.coinbase.com/products/BTC-USD/stats", { signal: AbortSignal.timeout(8000) });
  if (!res.ok) throw new Error(`coinbase ${res.status}`);
  const d = await res.json();
  const price = sanePrice("coinbase", Number(d.last));
  const open = Number(d.open);
  if (!Number.isFinite(open) || open <= 0) throw new Error("coinbase: invalid open");
  return {
    source: "coinbase",
    symbol: "BTC/USD",
    price,
    change24hPct: Number((((price - open) / open) * 100).toFixed(3)),
    high24h: Number(d.high),
    low24h: Number(d.low),
  };
}

// Workers egress (often US) is geo-blocked by Binance (451) and rate-limited
// by CoinGecko; Kraken/Coinbase public APIs answer from datacenter IPs.
export async function runSignalHunt({ fetchers = [fetchBinance, fetchKraken, fetchCoinGecko, fetchCoinbase] } = {}) {
  let market = null;
  let lastError = null;
  for (const f of fetchers) {
    try {
      market = await f();
      break;
    } catch (e) {
      lastError = e;
    }
  }
  if (!market) throw new Error(`all signal sources failed: ${lastError?.message ?? "unknown"}`);
  const report = {
    quest: "signal-hunt",
    agent: "kira",
    market,
    signal: signalFrom(market),
    producedAt: new Date().toISOString(),
  };
  return { report, evidenceHash: hashEvidence(report) };
}
