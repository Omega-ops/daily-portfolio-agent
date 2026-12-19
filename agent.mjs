// Portfolio agent.
// Daily report mode: reads the holdings snapshot, gets live prices online, adds earnings dates,
// options, shorts and account history, reads news, and emails one HTML report.
// Alert mode (ALERT_ONLY=1): checks stop-loss and big-move alerts during US market hours,
// and emails only new alerts (one per symbol and alert kind per day).
//
// Run report:  node agent.mjs
// Dry run:     DRY_RUN=1 node agent.mjs
// Fast alerts: ALERT_ONLY=1 node agent.mjs

import { readFile, writeFile, mkdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import {
  INDEXES,
  IDEAS,
  esc,
  money,
  pct,
  parseRss,
  matchNews,
  validatePortfolio,
  normalizeOption,
  normalizeShort,
  evaluateHolding,
  evaluateOption,
  evaluateShort,
  computeAccountValue,
  buildAlerts,
  optionLabel,
  daysUntil,
  isUsMarketOpen,
  buildHistoryEntry,
  updateHistory,
  summarizeHistory,
  MOVE_ALERT_PCT,
  NEAR_STOP_PCT,
  EARNINGS_SOON_DAYS,
} from "./lib.mjs";

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36";
const DRY_RUN = process.env.DRY_RUN === "1";
const ALERT_ONLY = process.env.ALERT_ONLY === "1";
const FORCE_ALERT = process.env.FORCE_ALERT === "1";
const REPORT_LABEL = (process.env.REPORT_LABEL || "").trim();
const SNAPSHOT_MAX_AGE_HOURS = Number(process.env.SNAPSHOT_MAX_AGE_HOURS || 24);
const REPORT_EMAIL = process.env.REPORT_EMAIL || "girishshenoy232@gmail.com";
const MAIL_FROM = process.env.MAIL_FROM || "Portfolio Agent <onboarding@resend.dev>";
const STATE_DIR = path.join(ROOT, ".state");
const HISTORY_FILE = path.join(STATE_DIR, "history.json");
const ALERT_STATE_FILE = path.join(STATE_DIR, "alerts.json");

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function getText(url, timeoutMs = 15000, headers = {}) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      signal: ctrl.signal,
      headers: { "User-Agent": UA, Accept: "*/*", ...headers },
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.text();
  } finally {
    clearTimeout(timer);
  }
}

async function getJson(url, timeoutMs = 15000, headers = {}) {
  const text = await getText(url, timeoutMs, headers);
  return JSON.parse(text);
}

// ---- Quotes and history (Yahoo Finance chart API) ----
async function getQuote(symbol, attempts = 3) {
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?range=1y&interval=1d`;
  let lastError = null;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      const json = await getJson(url);
      const result = json?.chart?.result?.[0];
      if (!result) throw new Error(json?.chart?.error?.description || "no data");
      const m = result.meta;
      const price = Number(m.regularMarketPrice);
      if (!Number.isFinite(price) || price <= 0) throw new Error("bad market price");
      const closes = (result.indicators?.quote?.[0]?.close || [])
        .map((v) => (typeof v === "number" ? v : null))
        .filter((v) => v !== null);
      let prevClose = closes.at(-2) ?? price;
      if (typeof m.regularMarketChangePercent === "number" && Number.isFinite(m.regularMarketChangePercent)) {
        prevClose = price / (1 + m.regularMarketChangePercent / 100);
      } else if (Number.isFinite(Number(m.previousClose)) && Number(m.previousClose) > 0) {
        prevClose = Number(m.previousClose);
      }
      if (!Number.isFinite(prevClose) || prevClose <= 0) prevClose = price;
      const avg = (arr) => (arr.length ? arr.reduce((a, b) => a + b, 0) / arr.length : null);
      const ma50 = closes.length >= 50 ? avg(closes.slice(-50)) : null;
      const ma200 = closes.length >= 200 ? avg(closes.slice(-200)) : null;
      const threeMonthsAgo = closes.length > 63 ? closes.at(-64) : null;
      return {
        ok: true,
        symbol,
        name: m.longName || m.shortName || symbol,
        price,
        prevClose,
        dayChangePct: ((price - prevClose) / prevClose) * 100,
        high52: Number.isFinite(Number(m.fiftyTwoWeekHigh)) ? Number(m.fiftyTwoWeekHigh) : null,
        low52: Number.isFinite(Number(m.fiftyTwoWeekLow)) ? Number(m.fiftyTwoWeekLow) : null,
        ma50,
        ma200,
        mom3m: threeMonthsAgo ? ((price - threeMonthsAgo) / threeMonthsAgo) * 100 : null,
      };
    } catch (err) {
      lastError = err;
      if (attempt < attempts) await sleep(700 * attempt);
    }
  }
  return { ok: false, symbol, error: String(lastError?.message || lastError || "quote failed") };
}

// ---- Earnings dates (Yahoo quoteSummary, needs cookie and crumb) ----
async function getYahooAuth() {
  const res = await fetch("https://fc.yahoo.com", {
    headers: { "User-Agent": UA, Accept: "*/*" },
    redirect: "manual",
    signal: AbortSignal.timeout(15000),
  });
  const setCookies = typeof res.headers.getSetCookie === "function" ? res.headers.getSetCookie() : [res.headers.get("set-cookie")].filter(Boolean);
  const cookie = setCookies
    .map((c) => String(c).split(";")[0])
    .filter(Boolean)
    .join("; ");
  if (!cookie) throw new Error("Yahoo did not send a session cookie.");
  const crumb = (
    await getText("https://query1.finance.yahoo.com/v1/test/getcrumb", 15000, { Cookie: cookie })
  ).trim();
  if (!crumb || crumb.includes("<")) throw new Error("Yahoo did not send a crumb.");
  return { cookie, crumb };
}

async function getEarningsMap(tickers) {
  const map = {};
  let auth;
  try {
    auth = await getYahooAuth();
  } catch (err) {
    console.warn(`Earnings dates unavailable: ${err.message}`);
    return map;
  }
  const results = await Promise.allSettled(
    tickers.map(async (symbol) => {
      const url =
        `https://query1.finance.yahoo.com/v10/finance/quoteSummary/${encodeURIComponent(symbol)}` +
        `?modules=calendarEvents&crumb=${encodeURIComponent(auth.crumb)}`;
      const json = await getJson(url, 15000, { Cookie: auth.cookie });
      const ev = json?.quoteSummary?.result?.[0]?.calendarEvents?.earnings;
      const d = ev?.earningsDate?.[0];
      if (!d) return [symbol, null];
      const date = d.fmt || (d.raw ? new Date(d.raw * 1000).toISOString().slice(0, 10) : null);
      if (!date) return [symbol, null];
      return [
        symbol,
        {
          date: String(date).slice(0, 10),
          isEstimate: Boolean(ev.isEarningsDateEstimate),
          daysUntil: daysUntil(date),
        },
      ];
    })
  );
  let failures = 0;
  for (let i = 0; i < results.length; i++) {
    const r = results[i];
    if (r.status === "fulfilled" && r.value[1]) map[r.value[0]] = r.value[1];
    else if (r.status === "rejected") failures++;
  }
  if (failures) console.warn(`Earnings date fetch failed for ${failures} ticker(s). Continuing without those dates.`);
  return map;
}

// ---- News (RSS) ----
async function getNews(tickers) {
  const feeds = [
    { url: "https://www.cnbc.com/id/100003114/device/rss/rss.html", source: "CNBC", scope: "market" },
    { url: "https://www.cnbc.com/id/10001147/device/rss/rss.html", source: "CNBC Markets", scope: "market" },
    { url: "https://www.cnbc.com/id/20910258/device/rss/rss.html", source: "CNBC Economy", scope: "market" },
    ...tickers.map((t) => ({
      url: `https://feeds.finance.yahoo.com/rss/2.0/headline?s=${encodeURIComponent(t)}&region=US&lang=en-US`,
      source: `Yahoo Finance (${t})`,
      scope: t,
    })),
  ];
  const results = await Promise.allSettled(feeds.map((f) => getText(f.url)));
  const cutoff = Date.now() - 48 * 3600 * 1000;
  const seen = new Set();
  const items = [];
  results.forEach((r, i) => {
    if (r.status !== "fulfilled") return;
    for (const item of parseRss(r.value, feeds[i].source)) {
      if (item.date && item.date.getTime() < cutoff) continue;
      const key = item.title
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, " ")
        .trim()
        .slice(0, 100);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      item.scope = feeds[i].scope;
      items.push(item);
    }
  });
  items.sort((a, b) => (b.date?.getTime() || 0) - (a.date?.getTime() || 0));
  return items;
}

// ---- Data loading for the private or local snapshot ----
async function loadPortfolio() {
  const inline = process.env.PORTFOLIO_JSON;
  if (inline && inline.trim()) {
    try {
      return validatePortfolio(JSON.parse(inline));
    } catch (err) {
      throw new Error(`PORTFOLIO_JSON is not valid portfolio JSON: ${err.message}`);
    }
  }
  const file = path.join(ROOT, "portfolio.json");
  try {
    const raw = await readFile(file, "utf8");
    return validatePortfolio(JSON.parse(raw));
  } catch (err) {
    throw new Error(
      `No holdings data could be loaded. Add the PORTFOLIO_JSON repository secret for GitHub Actions, or add a local portfolio.json file. (${err.message})`
    );
  }
}

async function readJsonFile(file, fallback) {
  try {
    return JSON.parse(await readFile(file, "utf8"));
  } catch (err) {
    if (err.code === "ENOENT") return fallback;
    throw err;
  }
}

async function writeJsonFile(file, data) {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, JSON.stringify(data, null, 2) + "\n", "utf8");
}

function snapshotInfo(portfolio) {
  const fetchedMs = Date.parse(portfolio.fetchedAt);
  const ageHours = Number.isFinite(fetchedMs) ? (Date.now() - fetchedMs) / 3600000 : NaN;
  return {
    ageHours,
    ageText: Number.isFinite(ageHours)
      ? `${ageHours < 1 ? "less than 1 hour" : ageHours.toFixed(0) + " hours"} old`
      : "age unknown",
    stale: !Number.isFinite(ageHours) || ageHours > SNAPSHOT_MAX_AGE_HOURS,
    fetchedAt: portfolio.fetchedAt,
    optionsCount: portfolio.options.length,
    shortsCount: portfolio.shorts.length,
  };
}

function evaluatePortfolio(portfolio, qMap, earningsMap = {}) {
  const normalizedOptions = portfolio.options.map((o, i) => normalizeOption(o, i));
  const normalizedShorts = portfolio.shorts.map((s) => normalizeShort(s));

  const stockValue = portfolio.holdings.reduce((sum, h) => {
    const q = qMap[h.symbol];
    const price = q?.ok ? q.price : h.lastPrice;
    return sum + price * h.quantity;
  }, 0);

  const holdings = portfolio.holdings.map((h) =>
    evaluateHolding(h, stockValue, qMap[h.symbol] || { ok: false, error: "no data" }, earningsMap[h.symbol] || null)
  );

  const optionsRaw = normalizedOptions.map((o) =>
    evaluateOption(
      o,
      o.optionSymbol ? qMap[o.optionSymbol] : null,
      o.underlyingSymbol ? qMap[o.underlyingSymbol] : null,
      0
    )
  );
  const shortsRaw = normalizedShorts.map((s) =>
    evaluateShort(s, qMap[s.symbol] || { ok: false, error: "no data" }, 0)
  );

  const optionsValue = optionsRaw.reduce((a, o) => a + o.value, 0);
  const shortValue = shortsRaw.reduce((a, s) => a + s.value, 0); // negative liability
  const account = computeAccountValue({
    stockValue,
    optionsValue,
    shortValue,
    cash: portfolio.cash,
  });
  const accountValue = account.accountValue;
  const options = optionsRaw.map((o) => ({ ...o, weight: accountValue > 0 ? (o.value / accountValue) * 100 : 0 }));
  const shorts = shortsRaw.map((s) => ({ ...s, weight: accountValue > 0 ? (s.exposure / accountValue) * 100 : 0 }));

  return { holdings, options, shorts, account };
}

// ---- Report HTML ----
function renderPositionNotes(heading, p) {
  return `<h3>${esc(heading)}</h3>
<ul>${p.notes.map((n) => `<li>${esc(n)}</li>`).join("")}${p.actions
    .map((a) => `<li><b>Action:</b> ${esc(a)}</li>`)
    .join("")}</ul>`;
}

function buildReport({
  portfolio,
  snapshot,
  holdings,
  options,
  shorts,
  account,
  indexes,
  news,
  impacts,
  ideas,
  alerts,
  historySummary,
  generatedAt,
  reportLabel,
}) {
  const cash = portfolio.cash;
  const accountValue = account.accountValue;
  const totalHoldings = account.stockValue;
  const totalCost = holdings.reduce((a, h) => a + h.purchasePrice * h.quantity, 0);
  const totalGain = totalHoldings - totalCost;
  const totalGainPct = totalCost > 0 ? (totalGain / totalCost) * 100 : 0;
  const cashPct = accountValue > 0 ? (cash / accountValue) * 100 : 0;
  const optionsValue = account.optionsValue;
  const shortValue = account.shortValue;
  const shortExposure = shorts.reduce((a, s) => a + s.exposure, 0);
  const shortWeight = accountValue > 0 ? (shortExposure / accountValue) * 100 : 0;
  const top3 = [...holdings].sort((a, b) => b.weight - a.weight).slice(0, 3);
  const top3Pct = top3.reduce((a, h) => a + h.weight, 0);
  const stockDayChange = holdings.reduce(
    (a, h) => a + (h.quote.ok ? (h.quote.price - h.quote.prevClose) * h.quantity : 0),
    0
  );
  const optionDayChange = options.reduce((a, o) => {
    if (!o.quote?.ok || !Number.isFinite(o.quote.prevClose)) return a;
    return a + (o.price - o.quote.prevClose) * o.multiplier * o.quantity;
  }, 0);
  const shortDayChange = shorts.reduce((a, s) => {
    if (!s.quote.ok || !Number.isFinite(s.quote.prevClose)) return a;
    return a + (s.quote.prevClose - s.price) * s.quantity;
  }, 0);
  const dayChange = stockDayChange + optionDayChange + shortDayChange;
  const priorValue = accountValue - dayChange;

  const summary = [];
  const valueParts = [`stocks ${money(totalHoldings)}`];
  if (options.length || optionsValue !== 0) valueParts.push(`options ${money(optionsValue)}`);
  if (shorts.length || shortValue !== 0) valueParts.push(`short positions ${money(shortValue)}`);
  valueParts.push(`cash ${money(cash)} (${cashPct.toFixed(1)}% of the account)`);
  summary.push(
    `Account value is ${money(accountValue)}, based on live prices found online: ${valueParts.join(", ")}.`
  );
  summary.push(`Stock gain or loss against your buy prices: ${money(totalGain)} (${pct(totalGainPct)}).`);
  summary.push(
    `In the latest trading session your positions moved ${money(dayChange)} (${pct(priorValue > 0 ? (dayChange / priorValue) * 100 : 0)}).`
  );
  if (options.length) summary.push(`Options are worth ${money(optionsValue)}.`);
  if (shorts.length) summary.push(`Short positions are a liability of ${money(Math.abs(shortValue))} (${shortWeight.toFixed(1)}% of the account). Losses on shorts can grow without a fixed limit.`);
  if (top3Pct >= 65)
    summary.push(`Your top 3 holdings (${top3.map((h) => h.symbol).join(", ")}) are ${top3Pct.toFixed(0)}% of your stocks. That is a concentrated portfolio. One bad earnings report can move the whole account.`);
  else summary.push(`Your top 3 holdings are ${top3Pct.toFixed(0)}% of your stocks.`);
  if (options.length === 0 && shorts.length === 0)
    summary.push("No options and no short positions are in the snapshot.");
  else
    summary.push(`The snapshot lists ${options.length} option position(s) and ${shorts.length} short position(s).`);

  const staleWarning = snapshot.stale
    ? `<div class="warn"><b>Snapshot is old.</b> The holdings snapshot was taken ${snapshot.ageText} (${esc(portfolio.fetchedAt)}). Account value uses live prices, but share counts, cash, buy prices, option details and short details come from the snapshot. You may have traded since then, so these may be wrong. Ask your assistant to refresh the snapshot before you act on this report.</div>`
    : "";

  const levelsSet = [...holdings, ...options, ...shorts].filter((h) => typeof h.stopLoss === "number").length;
  const alertsHtml =
    alerts.length > 0
      ? `<ul class="alerts">${alerts
          .map((a) => `<li><span class="pill">${esc(a.symbol)}</span>${esc(a.text)}</li>`)
          .join("")}</ul>`
      : `<p class="ok" style="margin:0;">No alerts today. No holding moved more than ${MOVE_ALERT_PCT}%, no stop-loss is near or hit, and no earnings date is within ${EARNINGS_SOON_DAYS} days.</p>`;
  const noStopNote =
    levelsSet === 0
      ? `<p class="muted" style="margin:8px 0 0;">No stop-loss levels are set yet. Add a number to a holding in the snapshot, like "stopLoss": 400, to get stop-loss alerts.</p>`
      : "";

  const portfolioActions = [];
  const overWeight = holdings.filter((h) => h.weight >= 25);
  if (overWeight.length)
    portfolioActions.push(`Trim the largest positions (${overWeight.map((h) => `${h.symbol} at ${h.weight.toFixed(1)}%`).join(", ")}) toward 20% each. Move the money to broad index funds (ideas below).`);
  const losers = holdings.filter((h) => h.gainPct <= -15 && typeof h.stopLoss !== "number");
  if (losers.length)
    portfolioActions.push(`Review your losing positions (${losers.map((h) => `${h.symbol} ${pct(h.gainPct, 1)}`).join(", ")}). Decide on a stop-loss level today so the loss cannot grow without a limit.`);
  if (cashPct >= 5)
    portfolioActions.push(`You hold ${money(cash)} in cash (${cashPct.toFixed(1)}%). Consider putting part of it to work in a broad index ETF instead of leaving it idle.`);
  if (holdings.every((h) => h.type === "Stock") && holdings.some((h) => ["AMZN", "MU", "TTWO", "ANT"].includes(h.symbol)))
    portfolioActions.push("All holdings are US stocks, mostly technology. Add a defensive or non-US fund to lower sector risk.");
  if (options.length === 0)
    portfolioActions.push("Options: you have no options positions. Avoid buying options for now; they can lose all their value fast. If you want to try them later, learn covered calls on a stock you already own first.");
  else
    portfolioActions.push(`Options: you hold ${options.length} option position(s). Check the expiry dates, moneyness and loss warnings in the Options section.`);
  if (shorts.length)
    portfolioActions.push(`Shorts: you hold ${shorts.length} short position(s). Losses can grow without a fixed limit. Keep a stop-loss for each short.`);

  const impactsHtml =
    impacts.length === 0
      ? `<p>No fresh headlines in the last 48 hours matched your holdings. Check the market section below.</p>`
      : impacts
          .map(
            (n) => `<div class="news">
  <div class="news-title">${esc(n.title)}</div>
  <div class="news-meta">${esc(n.source)}${n.date ? " · " + n.date.toUTCString() : ""}${n.link ? ` · <a href="${esc(n.link)}">read</a>` : ""}</div>
  <div class="news-impact"><b>May affect:</b> ${n.hits.map((h) => `${h.ticker === "ALL" ? "All holdings" : esc(h.ticker)} — ${esc(h.why)}`).join("; ")}</div>
</div>`
          )
          .join("");

  const shownTitles = new Set(impacts.map((n) => n.title));
  const marketNewsHtml = (() => {
    const market = news.filter((n) => n.scope === "market" && !shownTitles.has(n.title)).slice(0, 6);
    if (!market.length) return "<p>No other market headlines were available from the feeds today.</p>";
    return market
      .map(
        (n) => `<div class="news"><div class="news-title">${esc(n.title)}</div>
  <div class="news-meta">${esc(n.source)}${n.date ? " · " + n.date.toUTCString() : ""}${n.link ? ` · <a href="${esc(n.link)}">read</a>` : ""}</div></div>`
      )
      .join("");
  })();

  const historyHtml = (() => {
    const s = historySummary;
    if (!s) return "<p>No account history is saved yet.</p>";
    if (s.entries.length <= 1) {
      return `<p style="font-size:14px;line-height:1.5;margin:0;">History starts on ${esc(s.current.date)}. The next report will show the change.</p>`;
    }
    const parts = [
      `Since ${esc(s.first.date)} (${s.entries.length} saved days), account value changed ${money(s.changeSinceFirst)} (${pct(s.changeSinceFirstPct)}).`,
    ];
    if (s.previous) {
      parts.push(`Since the last saved day (${esc(s.previous.date)}), it changed ${money(s.changeFromPrevious)} (${pct(s.changeFromPreviousPct)}).`);
    }
    if (Math.abs(s.fallFromPeakPct) < 0.005) {
      parts.push(`The current value is the peak so far (${money(s.peak.accountValue)} on ${esc(s.peak.date)}).`);
    } else {
      parts.push(`Peak: ${money(s.peak.accountValue)} on ${esc(s.peak.date)}. The current value is ${Math.abs(s.fallFromPeakPct).toFixed(1)}% below the peak.`);
    }
    const rows = s.rows
      .map((e) => {
        const change =
          e.changePct === null
            ? `<span class="muted">—</span>`
            : `<span class="${e.changePct >= 0 ? "up" : "down"}">${pct(e.changePct)}</span>`;
        return `<tr><td>${esc(e.date)}</td><td class="num">${money(e.accountValue)}</td><td class="num">${change}</td></tr>`;
      })
      .join("");
    return `<p style="font-size:14px;line-height:1.5;margin:0 0 10px;">${parts.join(" ")}</p>
<table><tr><th>Date</th><th class="num">Account Value</th><th class="num">Change from Prior Day</th></tr>${rows}</table>
<p class="muted" style="margin-top:8px;">History is kept in a private GitHub Actions cache, not in the public repo. It shows the last 10 saved days here.</p>`;
  })();

  const heading = reportLabel ? `Daily Portfolio Report — ${esc(reportLabel)}` : "Daily Portfolio Report";
  const html = `<!doctype html>
<html><head><meta charset="utf-8"><title>Daily Portfolio Report</title>
<style>
body{margin:0;background:#f4f1ea;font-family:Georgia,'Times New Roman',serif;color:#1c2430;}
.wrap{max-width:760px;margin:0 auto;padding:24px 16px;}
.card{background:#fffdf8;border:1px solid #e2dccd;border-radius:10px;padding:20px 22px;margin:0 0 16px;}
h1{font-size:26px;margin:0 0 4px;letter-spacing:-0.5px;}
h2{font-size:18px;margin:0 0 12px;border-bottom:2px solid #1c2430;padding-bottom:6px;}
h3{font-size:15px;margin:14px 0 4px;}
.sub{color:#5b6470;font-size:13px;margin:0 0 18px;}
table{width:100%;border-collapse:collapse;font-family:Arial,Helvetica,sans-serif;font-size:13px;}
th{text-align:left;color:#5b6470;font-weight:600;border-bottom:1px solid #d9d2c2;padding:6px 6px;}
td{padding:8px 6px;border-bottom:1px solid #eee7d8;vertical-align:top;}
.num{text-align:right;white-space:nowrap;}
.up{color:#127a3d;font-weight:700;}.down{color:#b3261e;font-weight:700;}
.ticker{font-weight:700;font-family:Arial,Helvetica,sans-serif;}
.muted{color:#5b6470;font-size:12px;}
ul{margin:6px 0 0;padding-left:18px;}li{margin:0 0 6px;line-height:1.45;}
.news{padding:10px 0;border-bottom:1px solid #eee7d8;}
.news:last-child{border-bottom:none;}
.news-title{font-weight:700;font-size:14px;line-height:1.35;}
.news-meta{color:#5b6470;font-size:11px;font-family:Arial,Helvetica,sans-serif;margin:2px 0 4px;}
.news-impact{font-size:13px;background:#f1ede1;border-left:3px solid #8a6d1f;padding:5px 8px;border-radius:3px;}
.pill{display:inline-block;background:#1c2430;color:#fff;border-radius:3px;padding:1px 6px;font-size:11px;font-family:Arial,Helvetica,sans-serif;margin-right:4px;}
.idea{border-top:1px solid #eee7d8;padding:10px 0;}
.idea:first-of-type{border-top:none;}
.foot{font-size:11px;color:#5b6470;line-height:1.5;}
.warn{background:#fbe9e7;border:1px solid #b3261e;border-left:4px solid #b3261e;border-radius:4px;padding:10px 12px;margin:0 0 14px;font-size:13px;line-height:1.45;color:#7a1a14;}
.alerts{margin:0;padding-left:18px;}
.alerts li{margin:0 0 6px;font-size:14px;line-height:1.4;color:#7a1a14;font-weight:700;}
.ok{color:#127a3d;font-weight:700;}
a{color:#8a6d1f;}
</style></head>
<body><div class="wrap">
<div class="card">
<h1>${heading}</h1>
<p class="sub">Investopedia Stock Simulator · Generated ${esc(generatedAt)} · Holdings snapshot from ${esc(portfolio.fetchedAt)} (${esc(snapshot.ageText)})</p>
${staleWarning}
<p style="font-size:15px;line-height:1.5;margin:0;">${summary.map(esc).join(" ")}</p>
</div>

<div class="card">
<h2>Alerts</h2>
${alertsHtml}
${noStopNote}
</div>

<div class="card">
<h2>1. Holdings Evaluation</h2>
<table>
<tr><th>Ticker</th><th class="num">Shares</th><th class="num">Buy Price</th><th class="num">Price</th><th class="num">Day</th><th class="num">Value</th><th class="num">Weight</th><th class="num">Gain / Loss</th></tr>
${holdings
  .map(
    (h) => `<tr>
<td class="ticker">${esc(h.symbol)}<div class="muted" style="font-weight:400;">${esc(h.name)}</div></td>
<td class="num">${h.quantity}</td>
<td class="num">${money(h.purchasePrice)}</td>
<td class="num">${money(h.price)}</td>
<td class="num ${h.quote.ok && h.quote.dayChangePct >= 0 ? "up" : "down"}">${h.quote.ok ? pct(h.quote.dayChangePct) : "n/a"}</td>
<td class="num">${money(h.value)}</td>
<td class="num">${h.weight.toFixed(1)}%</td>
<td class="num ${h.gainPct >= 0 ? "up" : "down"}">${pct(h.gainPct, 1)}</td>
</tr>`
  )
  .join("")}
<tr><td class="ticker">Total</td><td class="num"></td><td class="num"></td><td class="num"></td><td class="num"></td><td class="num"><b>${money(totalHoldings)}</b></td><td class="num">100%</td><td class="num ${totalGain >= 0 ? "up" : "down"}">${pct(totalGainPct, 1)}</td></tr>
</table>
<p class="muted" style="margin-top:8px;">Cash: ${money(cash)} · Account value: ${money(accountValue)} · Options: ${options.length} · Shorts: ${shorts.length}</p>
${holdings.map((h) => renderPositionNotes(`${h.symbol} — ${h.name}`, h)).join("")}
${
  options.length
    ? `<h2 style="margin-top:22px;">Options</h2>
<table>
<tr><th>Contract</th><th class="num">Qty</th><th class="num">Buy Price</th><th class="num">Price</th><th class="num">Value</th><th class="num">Weight</th><th class="num">Gain / Loss</th></tr>
${options
  .map(
    (o) => `<tr>
<td class="ticker">${esc(optionLabel(o))}<div class="muted" style="font-weight:400;">${esc(o.name)}</div></td>
<td class="num">${o.quantity}</td>
<td class="num">${money(o.purchasePrice)}</td>
<td class="num">${money(o.price)}</td>
<td class="num">${money(o.value)}</td>
<td class="num">${o.weight.toFixed(1)}%</td>
<td class="num ${o.gainPct >= 0 ? "up" : "down"}">${pct(o.gainPct, 1)}</td>
</tr>`
  )
  .join("")}
<tr><td class="ticker">Total</td><td class="num"></td><td class="num"></td><td class="num"></td><td class="num"><b>${money(optionsValue)}</b></td><td class="num"></td><td class="num"></td></tr>
</table>
<p class="muted" style="margin-top:8px;">Option values use a live option quote when one is available; otherwise they use the snapshot option price. Each contract defaults to 100 shares.</p>
${options.map((o) => renderPositionNotes(`${optionLabel(o)} — ${o.name}`, o)).join("")}`
    : ""
}
${
  shorts.length
    ? `<h2 style="margin-top:22px;">Short Positions</h2>
<table>
<tr><th>Ticker</th><th class="num">Shares</th><th class="num">Sell Price</th><th class="num">Price</th><th class="num">Day</th><th class="num">Liability</th><th class="num">Exposure</th><th class="num">Gain / Loss</th></tr>
${shorts
  .map(
    (s) => `<tr>
<td class="ticker">${esc(s.symbol)}<div class="muted" style="font-weight:400;">${esc(s.name)}</div></td>
<td class="num">${s.quantity}</td>
<td class="num">${money(s.purchasePrice)}</td>
<td class="num">${money(s.price)}</td>
<td class="num ${s.quote.ok && s.quote.dayChangePct <= 0 ? "up" : "down"}">${s.quote.ok ? pct(-s.quote.dayChangePct) : "n/a"}</td>
<td class="num">${money(s.value)}</td>
<td class="num">${s.weight.toFixed(1)}%</td>
<td class="num ${s.gainPct >= 0 ? "up" : "down"}">${pct(s.gainPct, 1)}</td>
</tr>`
  )
  .join("")}
<tr><td class="ticker">Total</td><td class="num"></td><td class="num"></td><td class="num"></td><td class="num"></td><td class="num"><b>${money(shortValue)}</b></td><td class="num"></td><td class="num"></td></tr>
</table>
${shorts.map((s) => renderPositionNotes(`${s.symbol} — ${s.name}`, s)).join("")}`
    : ""
}
</div>

<div class="card">
<h2>2. Account History</h2>
${historyHtml}
</div>

<div class="card">
<h2>3. Market Today</h2>
<table>
${indexes
  .map(
    (ix) => `<tr><td class="ticker">${esc(ix.label)}</td><td class="num">${ix.quote.ok ? ix.quote.price.toLocaleString("en-US", { maximumFractionDigits: 2 }) : "n/a"}</td><td class="num ${ix.quote.ok && ix.quote.dayChangePct >= 0 ? "up" : "down"}">${ix.quote.ok ? pct(ix.quote.dayChangePct) : "n/a"}</td></tr>`
  )
  .join("")}
</table>
</div>

<div class="card">
<h2>4. News That May Affect Your Portfolio</h2>
${impactsHtml}
</div>

<div class="card">
<h2>5. Recommended Portfolio Actions</h2>
<ul>${portfolioActions.map((a) => `<li>${esc(a)}</li>`).join("")}</ul>
</div>

<div class="card">
<h2>6. Investment Ideas to Spread Risk</h2>
${ideas
  .map((x) => {
    const q = x.quote;
    return `<div class="idea"><span class="pill">${esc(x.symbol)}</span><b>${esc(x.name)}</b> — ${money(q.price)} <span class="${q.dayChangePct >= 0 ? "up" : "down"}">${pct(q.dayChangePct)}</span>
<div style="font-size:13px;line-height:1.45;margin-top:3px;">${esc(x.why)}</div>
<div class="muted" style="margin-top:3px;">52-week range: ${money(q.low52)} – ${money(q.high52)} · 3-month change: ${q.mom3m !== null ? pct(q.mom3m, 1) : "n/a"}</div></div>`;
  })
  .join("")}
<p class="muted" style="margin-top:10px;">These are ideas to research, not orders. Check fees and your goals before you buy.</p>
</div>

<div class="card">
<h2>Other Market Headlines</h2>
${marketNewsHtml}
</div>

<div class="card foot">
<b>Disclaimer:</b> This report is for education and a practice simulator account only. It is not financial advice. Data comes from public Yahoo Finance and news RSS feeds and may be delayed or wrong. Account value and stock prices are calculated from live quotes found online, using the share counts, cash, option details, short details and buy prices in the snapshot. Earnings dates can be estimates. Option prices can come from the snapshot when a live option quote is not available. If you buy or sell in the simulator, update the snapshot so the report stays correct.
</div>
</div></body></html>`;

  return { html, summary, portfolioActions, totalHoldings, totalGain, totalGainPct, cashPct, dayChange };
}

// ---- Fast alert email ----
function buildAlertEmail({ alerts, holdings, options, shorts, snapshot, generatedAt }) {
  const alertSymbols = new Set(alerts.map((a) => a.symbol));
  const all = [
    ...holdings.map((h) => ({ ...h, label: h.symbol })),
    ...options.map((o) => ({ ...o, label: optionLabel(o) })),
    ...shorts.map((s) => ({ ...s, label: s.symbol })),
  ];
  const affected = all.filter((p) => alertSymbols.has(p.symbol) || alertSymbols.has(p.label));
  const seen = new Set();
  const rows = affected
    .filter((p) => {
      const key = `${p.kind}:${p.label}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .map(
      (p) => `<tr><td class="ticker">${esc(p.label)}</td><td class="num">${money(p.price)}</td><td class="num ${p.gainPct >= 0 ? "up" : "down"}">${pct(p.gainPct, 1)}</td></tr>`
    )
    .join("");
  const warn = snapshot.stale
    ? `<div class="warn"><b>Snapshot is old.</b> The holdings snapshot was taken ${esc(snapshot.ageText)} (${esc(snapshot.fetchedAt)}). Share counts and cash may be wrong. Refresh the snapshot.</div>`
    : "";
  return `<!doctype html>
<html><head><meta charset="utf-8"><title>Portfolio Alert</title>
<style>
body{margin:0;background:#f4f1ea;font-family:Georgia,'Times New Roman',serif;color:#1c2430;}
.wrap{max-width:680px;margin:0 auto;padding:24px 16px;}
.card{background:#fffdf8;border:1px solid #e2dccd;border-radius:10px;padding:20px 22px;margin:0 0 16px;}
h1{font-size:24px;margin:0 0 4px;}
.sub{color:#5b6470;font-size:13px;margin:0 0 16px;}
table{width:100%;border-collapse:collapse;font-family:Arial,Helvetica,sans-serif;font-size:13px;}
th{text-align:left;color:#5b6470;border-bottom:1px solid #d9d2c2;padding:6px;}
td{padding:8px 6px;border-bottom:1px solid #eee7d8;}
.num{text-align:right;white-space:nowrap;}
.ticker{font-weight:700;}
.up{color:#127a3d;font-weight:700;}.down{color:#b3261e;font-weight:700;}
.alerts{margin:0;padding-left:18px;}
.alerts li{margin:0 0 8px;font-size:15px;line-height:1.4;color:#7a1a14;font-weight:700;}
.pill{display:inline-block;background:#1c2430;color:#fff;border-radius:3px;padding:1px 6px;font-size:11px;font-family:Arial,Helvetica,sans-serif;margin-right:4px;}
.warn{background:#fbe9e7;border:1px solid #b3261e;border-left:4px solid #b3261e;border-radius:4px;padding:10px 12px;margin:0 0 14px;font-size:13px;line-height:1.45;color:#7a1a14;}
.muted{color:#5b6470;font-size:12px;}
</style></head>
<body><div class="wrap">
<div class="card">
<h1>Portfolio Alert</h1>
<p class="sub">Generated ${esc(generatedAt)} · Holdings snapshot from ${esc(snapshot.ageText)}</p>
${warn}
<ul class="alerts">${alerts.map((a) => `<li><span class="pill">${esc(a.symbol)}</span>${esc(a.text)}</li>`).join("")}</ul>
</div>
<div class="card">
<table><tr><th>Position</th><th class="num">Price</th><th class="num">Gain / Loss</th></tr>${rows || `<tr><td colspan="3" class="muted">No price rows available.</td></tr>`}</table>
<p class="muted" style="margin-top:12px;">This is an early alert. The full daily report still comes at its normal time. This is not financial advice.</p>
</div>
</div></body></html>`;
}

// ---- Email ----
async function sendEmail(subject, html) {
  const key = process.env.RESEND_API_KEY;
  if (!key) throw new Error("RESEND_API_KEY is not set. Add it as a repository secret (or environment variable).");
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 20000);
  try {
    const res = await fetch("https://api.resend.com/emails", {
      method: "POST",
      signal: ctrl.signal,
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
      body: JSON.stringify({ from: MAIL_FROM, to: [REPORT_EMAIL], subject, html }),
    });
    const text = await res.text();
    if (!res.ok) throw new Error(`Resend HTTP ${res.status}: ${text.slice(0, 300)}`);
    return JSON.parse(text);
  } finally {
    clearTimeout(timer);
  }
}

// ---- Alert state ----
function pruneAlertState(state, now = Date.now()) {
  const sent = {};
  for (const [key, value] of Object.entries(state?.sent || {})) {
    const t = Date.parse(value);
    if (Number.isFinite(t) && now - t < 7 * 86400000) sent[key] = value;
  }
  return { sent };
}

function alertKey(alert, day) {
  return createHash("sha256").update(`${day}|${alert.scope}|${alert.symbol}|${alert.kind}`).digest("hex");
}

// ---- Modes ----
async function runAlerts(portfolio) {
  if (!FORCE_ALERT && !isUsMarketOpen()) {
    console.log("US market is closed. Alert check skipped.");
    return;
  }
  const snapshot = snapshotInfo(portfolio);
  if (snapshot.stale) {
    console.warn(`Snapshot is old (${snapshot.ageText}). Alerts use the saved share counts. Refresh the snapshot.`);
  }
  const optionSymbols = portfolio.options
    .map((o, i) => normalizeOption(o, i))
    .flatMap((o) => [o.optionSymbol, o.underlyingSymbol])
    .filter(Boolean);
  const shortSymbols = portfolio.shorts.map((s) => normalizeShort(s).symbol).filter(Boolean);
  const needed = [
    ...new Set([...portfolio.holdings.map((h) => h.symbol), ...shortSymbols, ...optionSymbols]),
  ];
  const quotes = await Promise.all(needed.map(async (s) => [s, await getQuote(s)]));
  const qMap = Object.fromEntries(quotes);

  const failedStocks = portfolio.holdings.filter((h) => !qMap[h.symbol]?.ok);
  const failedShorts = portfolio.shorts.filter((s) => !qMap[normalizeShort(s).symbol]?.ok);
  if (failedStocks.length) {
    console.warn(`Live quote failed for: ${failedStocks.map((h) => h.symbol).join(", ")}. Those stocks were skipped for this alert check.`);
  }
  if (failedShorts.length) {
    console.warn(`Live quote failed for short position(s): ${failedShorts.map((s) => normalizeShort(s).symbol).join(", ")}. Those shorts were skipped.`);
  }

  const evaluated = evaluatePortfolio(portfolio, qMap, {});
  const allAlerts = buildAlerts(evaluated.holdings, evaluated.options, evaluated.shorts);
  const fastKinds = new Set(["move", "stop", "near-stop"]);
  const alerts = allAlerts.filter((a) => fastKinds.has(a.kind));
  if (alerts.length === 0) {
    console.log("No fast alerts.");
    return;
  }

  const day = new Date().toISOString().slice(0, 10);
  const state = pruneAlertState(await readJsonFile(ALERT_STATE_FILE, { sent: {} }));
  const fresh = alerts.filter((a) => !state.sent[alertKey(a, day)]);
  if (fresh.length === 0) {
    console.log("All alerts for today were already sent.");
    return;
  }

  const symbols = [...new Set(fresh.map((a) => a.symbol))];
  const stalePrefix = snapshot.stale ? "[Snapshot old] " : "";
  const subject = `${stalePrefix}Portfolio Alert — ${symbols.join(", ")} (${fresh.length})`;
  const html = buildAlertEmail({
    alerts: fresh,
    holdings: evaluated.holdings.filter((h) => h.quote.ok),
    options: evaluated.options,
    shorts: evaluated.shorts.filter((s) => s.quote.ok),
    snapshot,
    generatedAt: new Date().toUTCString(),
  });
  console.log(subject);
  for (const a of fresh) console.log(`  ${a.symbol}: ${a.text}`);

  if (DRY_RUN) {
    console.log("DRY_RUN=1: alert email not sent; alert state not changed.");
    return;
  }
  const sent = await sendEmail(subject, html);
  const nowIso = new Date().toISOString();
  for (const a of fresh) state.sent[alertKey(a, day)] = nowIso;
  await writeJsonFile(ALERT_STATE_FILE, state);
  console.log(`Alert email sent to ${REPORT_EMAIL}: id ${sent.id}`);
}

async function runReport(portfolio) {
  const tickers = portfolio.holdings.map((h) => h.symbol);
  const normalizedOptions = portfolio.options.map((o, i) => normalizeOption(o, i));
  const normalizedShorts = portfolio.shorts.map((s) => normalizeShort(s));
  const optionSymbols = normalizedOptions.flatMap((o) => [o.optionSymbol, o.underlyingSymbol]).filter(Boolean);
  const shortSymbols = normalizedShorts.map((s) => s.symbol).filter(Boolean);
  const ideaSymbols = IDEAS.map((i) => i.symbol);
  const allSymbols = [...new Set([...tickers, ...optionSymbols, ...shortSymbols, ...ideaSymbols])];

  const [symbolQuotes, indexQuotes, news, earningsMap] = await Promise.all([
    Promise.all(allSymbols.map(async (s) => [s, await getQuote(s)])),
    Promise.all(INDEXES.map(async (ix) => ({ ...ix, quote: await getQuote(ix.symbol) }))),
    getNews(tickers),
    getEarningsMap(tickers),
  ]);
  const qMap = Object.fromEntries(symbolQuotes);

  const failedStocks = portfolio.holdings.filter((h) => !qMap[h.symbol]?.ok);
  if (failedStocks.length) {
    throw new Error(
      `Live price failed for ${failedStocks.map((h) => `${h.symbol} (${qMap[h.symbol]?.error || "unknown error"})`).join(", ")}. The report was not sent because account value must use live online prices.`
    );
  }
  const failedShorts = normalizedShorts.filter((s) => !qMap[s.symbol]?.ok);
  if (failedShorts.length) {
    throw new Error(
      `Live price failed for short position(s) ${failedShorts.map((s) => s.symbol).join(", ")}. The report was not sent because account value must use live online prices.`
    );
  }

  const { holdings, options, shorts, account } = evaluatePortfolio(portfolio, qMap, earningsMap);

  const matched = news.map((n) => ({ ...n, hits: matchNews(n, tickers) })).filter((n) => n.hits.length > 0);
  const specificNews = matched.filter((n) => n.hits.some((h) => h.ticker !== "ALL"));
  const generalNews = matched.filter((n) => !n.hits.some((h) => h.ticker !== "ALL"));
  const impacts = [...specificNews, ...generalNews].slice(0, 12);

  const ideas = IDEAS.map((idea) => ({ ...idea, quote: qMap[idea.symbol] })).filter((x) => x.quote?.ok);
  const now = new Date();
  const generatedAt = now.toUTCString();
  const dateSlug = now.toISOString().slice(0, 10);
  const snapshot = snapshotInfo(portfolio);

  const loadedHistory = await readJsonFile(HISTORY_FILE, []);
  const entry = buildHistoryEntry({
    date: dateSlug,
    generatedAt: now.toISOString(),
    accountValue: account.accountValue,
    stockValue: account.stockValue,
    optionsValue: account.optionsValue,
    shortValue: account.shortValue,
    cash: portfolio.cash,
  });
  const history = updateHistory(loadedHistory, entry);
  const historySummary = summarizeHistory(history, dateSlug);

  const alerts = buildAlerts(holdings, options, shorts);

  const report = buildReport({
    portfolio,
    snapshot,
    holdings,
    options,
    shorts,
    account,
    indexes: indexQuotes,
    news,
    impacts,
    ideas,
    alerts,
    historySummary,
    generatedAt,
    reportLabel: REPORT_LABEL,
  });

  const outDir = path.join(ROOT, "reports");
  await mkdir(outDir, { recursive: true });
  const outFile = path.join(outDir, `report-${dateSlug}.html`);
  await writeFile(outFile, report.html, "utf8");
  await writeJsonFile(HISTORY_FILE, history);

  const labelPrefix = REPORT_LABEL ? `${REPORT_LABEL} — ` : "";
  const stalePrefix = snapshot.stale ? "[Snapshot old] " : "";
  const subject = `${stalePrefix}${labelPrefix}Daily Portfolio Report — ${dateSlug} — account ${money(account.accountValue)}, stocks ${pct(report.totalGainPct, 1)}`;

  console.log(subject);
  console.log(`Snapshot age: ${snapshot.ageText}${snapshot.stale ? ` — STALE (limit ${SNAPSHOT_MAX_AGE_HOURS}h). Refresh the snapshot.` : " — fresh"}`);
  console.log(`Holdings report saved: ${path.relative(ROOT, outFile)}`);
  console.log(`News items read: ${news.length}; matched to holdings: ${impacts.length}`);
  console.log(`Alerts: ${alerts.length}${alerts.length ? " — " + alerts.map((a) => `${a.symbol}: ${a.text}`).join(" | ") : ""}`);
  for (const h of holdings) {
    console.log(`  ${h.symbol}: ${money(h.value)} (${h.weight.toFixed(1)}%), gain ${pct(h.gainPct, 1)}, quote ${h.quote.ok ? money(h.price) : "FAILED"}`);
  }
  for (const o of options) console.log(`  OPTION ${optionLabel(o)}: ${money(o.value)} (${o.weight.toFixed(1)}%), gain ${pct(o.gainPct, 1)}`);
  for (const s of shorts) console.log(`  SHORT ${s.symbol}: liability ${money(s.value)}, exposure ${s.weight.toFixed(1)}%, gain ${pct(s.gainPct, 1)}`);
  console.log(`History entries: ${history.length} (latest account value ${money(account.accountValue)})`);
  console.log(`Earnings dates loaded: ${Object.keys(earningsMap).length} of ${tickers.length}`);

  if (DRY_RUN) {
    console.log("DRY_RUN=1: email not sent.");
  } else {
    const sent = await sendEmail(subject, report.html);
    console.log(`Email sent to ${REPORT_EMAIL}: id ${sent.id}`);
  }
}

async function main() {
  const portfolio = await loadPortfolio();
  if (ALERT_ONLY) await runAlerts(portfolio);
  else await runReport(portfolio);
}

try {
  await main();
} catch (err) {
  console.error(`ERROR: ${err?.message || err}`);
  process.exitCode = 1;
}
