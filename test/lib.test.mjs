import { test } from "node:test";
import assert from "node:assert/strict";
import {
  validatePortfolio,
  evaluateHolding,
  normalizeOption,
  evaluateOption,
  normalizeShort,
  evaluateShort,
  computeAccountValue,
  buildAlerts,
  matchNews,
  optionLabel,
  updateHistory,
  summarizeHistory,
  parseRss,
  isUsMarketOpen,
} from "../lib.mjs";

function futureDate(days) {
  return new Date(Date.now() + days * 86400000).toISOString().slice(0, 10);
}

function quote(overrides = {}) {
  const price = overrides.price ?? 100;
  const prevClose = overrides.prevClose ?? 98;
  return {
    ok: true,
    symbol: "TEST",
    price,
    prevClose,
    dayChangePct: overrides.dayChangePct ?? ((price - prevClose) / prevClose) * 100,
    high52: 120,
    low52: 70,
    ma50: 95,
    ma200: 90,
    mom3m: 8,
    ...overrides,
  };
}

test("validatePortfolio checks holdings and cash", () => {
  const p = validatePortfolio({
    fetchedAt: "2026-12-19T04:12:07Z",
    cash: 50,
    holdings: [
      { symbol: "aapl", quantity: 2, purchasePrice: 100, lastPrice: 110, stopLoss: 90 },
    ],
  });
  assert.equal(p.holdings[0].symbol, "AAPL");
  assert.equal(p.cash, 50);
  assert.deepEqual(p.options, []);
  assert.deepEqual(p.shorts, []);
  assert.throws(() => validatePortfolio({ cash: 0, holdings: [] }), /at least one stock/);
  assert.throws(() => validatePortfolio({ cash: -1, holdings: [{ symbol: "A", quantity: 1, purchasePrice: 1 }] }), /cash/);
});

test("evaluateHolding uses live quote and adds earnings note", () => {
  const h = { symbol: "AMZN", name: "Amazon", quantity: 10, purchasePrice: 80, lastPrice: 90, stopLoss: 85 };
  const r = evaluateHolding(h, 1000, quote({ symbol: "AMZN", price: 100 }), {
    date: futureDate(5),
    isEstimate: true,
    daysUntil: 5,
  });
  assert.equal(r.value, 1000);
  assert.equal(r.weight, 100);
  assert.equal(r.gainPct, 25);
  assert.ok(r.notes.some((n) => n.includes("Next earnings date") && n.includes("estimated")));
  assert.ok(r.notes.some((n) => n.includes("Stop-loss level set at $85.00")));
});

test("buildAlerts finds big moves, stop-loss, near stop-loss and earnings soon", () => {
  const moveAndNear = {
    symbol: "AMZN",
    price: 99,
    stopLoss: 95,
    quote: { ok: true, dayChangePct: 6.2 },
    earnings: { date: futureDate(4), isEstimate: false, daysUntil: 4 },
  };
  const kinds = buildAlerts([moveAndNear]).map((a) => a.kind);
  assert.ok(kinds.includes("move"));
  assert.ok(kinds.includes("near-stop"));
  assert.ok(kinds.includes("earnings"));

  const stop = buildAlerts([{ symbol: "V", price: 94, stopLoss: 95, quote: { ok: true, dayChangePct: 1 } }]);
  assert.ok(stop.some((a) => a.kind === "stop"));

  const notNear = buildAlerts([{ symbol: "V", price: 100, stopLoss: 95, quote: { ok: true, dayChangePct: 1 } }]);
  assert.equal(notNear.length, 0);

  const laterEarnings = buildAlerts([
    { symbol: "V", price: 100, stopLoss: 80, quote: { ok: true, dayChangePct: 1 }, earnings: { date: futureDate(12), daysUntil: 12 } },
  ]);
  assert.equal(laterEarnings.length, 0);

  const failedQuote = buildAlerts([{ symbol: "MU", price: 50, stopLoss: 100, quote: { ok: false } }]);
  assert.equal(failedQuote.length, 0);
});

test("buildAlerts supports option expiry and short stop-loss", () => {
  const opt = {
    symbol: "AAPL",
    optionType: "call",
    strike: 200,
    expiry: futureDate(3),
    quantity: 1,
    multiplier: 100,
    purchasePrice: 5,
    lastPrice: 5,
    price: 5,
    priceSource: "snapshot",
    stopLoss: null,
  };
  const optAlerts = buildAlerts([], [opt], []);
  assert.ok(optAlerts.some((a) => a.kind === "expiry" && a.scope === "option"));

  const shortStop = {
    symbol: "XYZ",
    price: 110,
    stopLoss: 105,
    quote: { ok: true, dayChangePct: 1 },
  };
  const shortAlerts = buildAlerts([], [], [shortStop]);
  assert.ok(shortAlerts.some((a) => a.kind === "stop" && a.scope === "short"));

  const shortNear = buildAlerts([], [], [{ ...shortStop, price: 102 }]);
  assert.ok(shortNear.some((a) => a.kind === "near-stop" && a.scope === "short"));

  const shortMove = buildAlerts([], [], [{ ...shortStop, stopLoss: 200, price: 100, quote: { ok: true, dayChangePct: 7 } }]);
  assert.ok(shortMove.some((a) => a.kind === "move"));
});

test("matchNews blocks false positives and keeps real hits", () => {
  const tickers = ["AMZN", "ANT", "MU", "TTWO", "V"];
  assert.equal(matchNews({ title: "Visa rules for tourists change", description: "" }, tickers).length, 0);
  assert.equal(matchNews({ title: "Potato chips are on sale", description: "" }, tickers).length, 0);
  assert.equal(matchNews({ title: "Holiday travel hits record", description: "" }, tickers).length, 0);
  assert.equal(matchNews({ title: "Amazon launches a new service", description: "" }, tickers)[0].ticker, "AMZN");
  assert.ok(matchNews({ title: "Micron shares rise on memory chip demand", description: "" }, tickers).some((h) => h.ticker === "MU"));
  assert.ok(matchNews({ title: "Visa stock rises after strong card spending", description: "" }, tickers).some((h) => h.ticker === "V"));
});

test("evaluateOption values contracts and warns on size and expiry", () => {
  const o = normalizeOption({
    symbol: "AAPL",
    optionType: "call",
    strike: 200,
    expiry: futureDate(10),
    quantity: 1,
    purchasePrice: 5,
    lastPrice: 6,
    multiplier: 100,
  });
  const r = evaluateOption(o, null, quote({ symbol: "AAPL", price: 210 }), 10000);
  assert.equal(r.value, 600);
  assert.equal(r.gainPct, 20);
  assert.equal(r.weight, 6);
  assert.ok(r.notes.some((n) => n.includes("in the money")));
  assert.ok(r.actions.some((a) => a.includes("Expires in")));
  assert.ok(r.actions.some((a) => a.includes("Large option position")));
  assert.equal(optionLabel(o), `AAPL $200 Call ${o.expiry}`);
});

test("evaluateShort values liability, exposure and gain", () => {
  const s = normalizeShort({ symbol: "xyz", quantity: 10, purchasePrice: 100, lastPrice: 95, stopLoss: 110 });
  const r = evaluateShort(s, quote({ symbol: "XYZ", price: 90 }), 10000);
  assert.equal(r.symbol, "XYZ");
  assert.equal(r.value, -900);
  assert.equal(r.exposure, 900);
  assert.equal(r.gain, 100);
  assert.equal(r.gainPct, 10);
  assert.equal(r.weight, 9);
  assert.ok(r.notes.some((n) => n.includes("Short position")));
});

test("computeAccountValue adds stocks, options, shorts and cash", () => {
  const a = computeAccountValue({ stockValue: 1000, optionsValue: 200, shortValue: -100, cash: 50 });
  assert.equal(a.accountValue, 1150);
  assert.equal(a.holdingsValue, 1100);
});

test("history updates one entry per date and shows trend", () => {
  let h = updateHistory([], { date: "2026-12-17", generatedAt: "x", accountValue: 1000, stockValue: 900, optionsValue: 0, shortValue: 0, cash: 100 });
  h = updateHistory(h, { date: "2026-12-18", generatedAt: "x", accountValue: 1100, stockValue: 980, optionsValue: 0, shortValue: 0, cash: 100 });
  h = updateHistory(h, { date: "2026-12-19", generatedAt: "x", accountValue: 1050, stockValue: 940, optionsValue: 0, shortValue: 0, cash: 100 });
  assert.equal(h.length, 3);

  let replaced = updateHistory(h, { date: "2026-12-19", generatedAt: "y", accountValue: 1060, stockValue: 950, optionsValue: 0, shortValue: 0, cash: 100 });
  assert.equal(replaced.length, 3);
  assert.equal(replaced[2].accountValue, 1060);

  const s = summarizeHistory(replaced, "2026-12-19");
  assert.equal(s.first.date, "2026-12-17");
  assert.equal(s.previous.date, "2026-12-18");
  assert.equal(s.changeSinceFirst, 60);
  assert.equal(s.peak.date, "2026-12-18");
  assert.equal(s.rows.length, 3);
  assert.ok(s.fallFromPeakPct < 0);
});

test("parseRss reads titles and dates", () => {
  const xml = `<rss><channel><item><title>Amazon &amp; AI news</title><pubDate>Sat, 19 Dec 2026 06:00:00 GMT</pubDate><link>https://example.com/a</link><description><![CDATA[<p>Hello</p>]]></description></item></channel></rss>`;
  const items = parseRss(xml, "Test");
  assert.equal(items.length, 1);
  assert.equal(items[0].title, "Amazon & AI news");
  assert.ok(items[0].date instanceof Date);
});

test("isUsMarketOpen checks New York weekday and hours", () => {
  assert.equal(isUsMarketOpen(new Date("2026-12-21T15:00:00Z")), true);
  assert.equal(isUsMarketOpen(new Date("2026-12-21T13:00:00Z")), false);
  assert.equal(isUsMarketOpen(new Date("2026-12-21T21:00:00Z")), false);
  assert.equal(isUsMarketOpen(new Date("2026-12-20T15:00:00Z")), false);
});
