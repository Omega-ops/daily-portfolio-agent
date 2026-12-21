// Pure helpers for the Investopedia snapshot refresh.
// No network calls and no browser imports, so tests can run offline.

import { validatePortfolio } from "./lib.mjs";

function num(value, fallback = NaN) {
  if (value === null || value === undefined || value === "") return fallback;
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

export function extractVerificationCode({ subject = "", text = "" } = {}) {
  const subjectText = String(subject || "");
  const subjectMatch = subjectText.match(/\b(\d{5})\b/);
  if (subjectMatch) return subjectMatch[1];

  const body = String(text || "");
  const bodyMatch = body.match(
    /(?:enter the code below|verification code|one-time code|enter your unique code)[\s\S]{0,240}?\b(\d{5})\b/i
  );
  if (bodyMatch) return bodyMatch[1];

  return null;
}

function optionKey(option) {
  const underlying = String(option?.underlyingSymbol || option?.symbol || "").trim().toUpperCase();
  const type = String(option?.optionType || "").trim().toLowerCase();
  const strike = num(option?.strike ?? option?.strikePrice, 0);
  const expiry = String(option?.expiry || option?.expirationDate || "").slice(0, 10);
  return `${underlying}|${type}|${strike}|${expiry}`;
}

// Cache has the newest share counts. If the user edits PORTFOLIO_JSON to change
// a stop-loss, that value should win over the copy in the cache.
export function mergeStopLossSources(cacheSnapshot, secretSnapshot) {
  const base = cacheSnapshot || secretSnapshot || null;
  if (!base || !secretSnapshot) return base;

  const merged = {
    ...base,
    holdings: [...(base.holdings || [])],
    options: [...(base.options || [])],
    shorts: [...(base.shorts || [])],
  };

  for (const incoming of secretSnapshot.holdings || []) {
    const symbol = String(incoming?.symbol || "").trim().toUpperCase();
    const i = merged.holdings.findIndex((h) => String(h?.symbol || "").trim().toUpperCase() === symbol);
    if (i >= 0) merged.holdings[i] = { ...merged.holdings[i], stopLoss: incoming.stopLoss ?? null };
    else merged.holdings.push(incoming);
  }

  for (const incoming of secretSnapshot.options || []) {
    const key = optionKey(incoming);
    const i = merged.options.findIndex((o) => optionKey(o) === key);
    if (i >= 0) merged.options[i] = { ...merged.options[i], stopLoss: incoming.stopLoss ?? null };
    else merged.options.push(incoming);
  }

  for (const incoming of secretSnapshot.shorts || []) {
    const symbol = String(incoming?.symbol || "").trim().toUpperCase();
    const i = merged.shorts.findIndex((s) => String(s?.symbol || "").trim().toUpperCase() === symbol);
    if (i >= 0) merged.shorts[i] = { ...merged.shorts[i], stopLoss: incoming.stopLoss ?? null };
    else merged.shorts.push(incoming);
  }

  return merged;
}

export function buildSnapshot({
  portfolioId,
  summary,
  stockTrades = [],
  optionTrades = [],
  shortTrades = [],
  previous = null,
  fetchedAt = new Date().toISOString(),
}) {
  const previousHoldings = previous?.holdings || [];
  const previousOptions = previous?.options || [];
  const previousShorts = previous?.shorts || [];

  const holdings = (stockTrades || []).map((trade) => {
    const symbol = String(trade?.symbol || trade?.stock?.symbol || "").trim().toUpperCase();
    const old = previousHoldings.find((h) => String(h?.symbol || "").trim().toUpperCase() === symbol);
    const quantity = num(trade?.quantity);
    const purchasePrice = num(trade?.purchasePrice);
    const lastPrice = num(
      trade?.stock?.technical?.lastPrice,
      num(trade?.lastPrice, quantity > 0 && trade?.marketValue != null ? num(trade.marketValue) / quantity : purchasePrice)
    );
    return {
      symbol,
      name: trade?.stock?.description || old?.name || symbol,
      type: "Stock",
      quantity,
      purchasePrice,
      lastPrice,
      stopLoss: old?.stopLoss ?? null,
    };
  });

  const options = (optionTrades || []).map((trade) => {
    const option = trade?.option || {};
    const underlying = String(option?.stock?.symbol || trade?.symbol || "").trim().toUpperCase();
    const optionSymbol = option?.symbol || null;
    const optionType = option?.isPut ? "put" : "call";
    const strike = num(option?.strikePrice ?? option?.strike);
    const expiry = String(option?.expirationDate || option?.expiry || "").slice(0, 10);
    const quantity = num(trade?.quantity);
    const purchasePrice = num(trade?.purchasePrice);
    const contractCount = quantity > 0 ? quantity * 100 : 1;
    const lastPrice = num(
      option?.lastPrice,
      num(trade?.marketValue, purchasePrice * contractCount) / contractCount
    );
    const key = optionKey({ underlyingSymbol: underlying, optionType, strike, expiry });
    const old =
      previousOptions.find((o) => optionKey(o) === key) ||
      previousOptions.find((o) => optionSymbol && o.optionSymbol === optionSymbol);

    return {
      symbol: underlying,
      underlyingSymbol: underlying,
      optionSymbol,
      optionType,
      strike,
      expiry,
      quantity,
      purchasePrice,
      lastPrice,
      multiplier: old?.multiplier ?? 100,
      stopLoss: old?.stopLoss ?? null,
      name:
        old?.name ||
        `${underlying} ${optionType.toUpperCase()} ${strike} exp ${expiry}`,
    };
  });

  const shorts = (shortTrades || []).map((trade) => {
    const symbol = String(trade?.symbol || trade?.stock?.symbol || "").trim().toUpperCase();
    const old = previousShorts.find((s) => String(s?.symbol || "").trim().toUpperCase() === symbol);
    const quantity = Math.abs(num(trade?.quantity));
    const purchasePrice = num(trade?.purchasePrice);
    const lastPrice = num(
      trade?.stock?.technical?.lastPrice,
      num(trade?.lastPrice, quantity > 0 ? Math.abs(num(trade?.marketValue, purchasePrice * quantity)) / quantity : purchasePrice)
    );
    return {
      symbol,
      name: trade?.stock?.description || old?.name || symbol,
      quantity,
      purchasePrice,
      lastPrice,
      stopLoss: old?.stopLoss ?? null,
    };
  });

  const snapshot = {
    source: "Investopedia Stock Simulator",
    portfolioId: String(portfolioId),
    fetchedAt,
    accountValue: num(summary?.accountValue, 0),
    cash: num(summary?.cash),
    buyingPower: num(summary?.buyingPower, undefined),
    holdings,
    options,
    shorts,
  };

  return validatePortfolio(snapshot);
}
