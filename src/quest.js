// Signal Hunt — Kira's quest. Real work: fetch live market data, produce a
// signal report, hash it as evidence. Primary + fallback public sources;
// the evidence records whichever source answered.
import { hashEvidence } from "./receipts.js";

async function fetchBinance() {
  const res = await fetch("https://api.binance.com/api/v3/ticker/24hr?symbol=BTCUSDT", { signal: AbortSignal.timeout(8000) });
  if (!res.ok) throw new Error(`binance ${res.status}`);
  const d = await res.json();
  return {
    source: "binance",
    symbol: "BTCUSDT",
    price: Number(d.lastPrice),
    change24hPct: Number(d.priceChangePercent),
    high24h: Number(d.highPrice),
    low24h: Number(d.lowPrice),
  };
}

async function fetchCoinGecko() {
  const res = await fetch("https://api.coingecko.com/api/v3/simple/price?ids=bitcoin&vs_currencies=usd&include_24hr_change=true", { signal: AbortSignal.timeout(8000) });
  if (!res.ok) throw new Error(`coingecko ${res.status}`);
  const d = await res.json();
  return {
    source: "coingecko",
    symbol: "BTC/USD",
    price: d.bitcoin.usd,
    change24hPct: Number(d.bitcoin.usd_24h_change?.toFixed(3) ?? 0),
    high24h: null,
    low24h: null,
  };
}

export function signalFrom(market) {
  const c = market.change24hPct;
  const direction = c > 1 ? "bullish" : c < -1 ? "bearish" : "neutral";
  const rangePct = market.high24h && market.low24h ? Number((((market.high24h - market.low24h) / market.price) * 100).toFixed(3)) : null;
  return {
    direction,
    confidence: Math.min(0.95, Number((0.5 + Math.abs(c) / 20).toFixed(3))),
    rangePct,
    summary: `BTC ${direction}: ${c >= 0 ? "+" : ""}${c}% in 24h at $${market.price.toLocaleString("en-US")}${rangePct ? `, 24h range ${rangePct}%` : ""}.`,
  };
}

async function fetchKraken() {
  const res = await fetch("https://api.kraken.com/0/public/Ticker?pair=XBTUSD", { signal: AbortSignal.timeout(8000) });
  if (!res.ok) throw new Error(`kraken ${res.status}`);
  const d = await res.json();
  const t = d.result?.XXBTZUSD;
  if (!t) throw new Error("kraken: unexpected payload");
  const price = Number(t.c[0]);
  const open = Number(t.o);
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
  const res = await fetch("https://api.coinbase.com/v2/prices/BTC-USD/spot", { signal: AbortSignal.timeout(8000) });
  if (!res.ok) throw new Error(`coinbase ${res.status}`);
  const d = await res.json();
  return {
    source: "coinbase",
    symbol: "BTC/USD",
    price: Number(d.data.amount),
    change24hPct: 0,
    high24h: null,
    low24h: null,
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
