// Shared helpers and pure rules for the portfolio agent.
// No network calls here, so the tests can run offline.

export const MOVE_ALERT_PCT = 5;
export const NEAR_STOP_PCT = 5;
export const EARNINGS_SOON_DAYS = 7;

export const INDEXES = [
  { symbol: "^GSPC", label: "S&P 500" },
  { symbol: "^IXIC", label: "Nasdaq Composite" },
  { symbol: "^DJI", label: "Dow Jones" },
];

// Broad funds suggested as ideas to spread risk (not advice).
export const IDEAS = [
  {
    symbol: "VOO",
    name: "Vanguard S&P 500 ETF",
    why: "Owns the 500 largest US companies. A simple core holding to spread risk across sectors.",
  },
  {
    symbol: "VTI",
    name: "Vanguard Total Stock Market ETF",
    why: "Covers the whole US market, including small and mid-size companies.",
  },
  {
    symbol: "SCHD",
    name: "Schwab US Dividend Equity ETF",
    why: "Holds dividend-paying US companies. Adds income and steadier value stocks.",
  },
  {
    symbol: "VXUS",
    name: "Vanguard Total International Stock ETF",
    why: "Adds companies outside the US. Your portfolio holds only US stocks now.",
  },
  {
    symbol: "BND",
    name: "Vanguard Total Bond Market ETF",
    why: "Bonds can soften stock swings. Useful when most of the portfolio is in tech.",
  },
];

// Headline keyword -> holdings that the news may affect, with a plain reason.
// Patterns are kept narrow so unrelated headlines do not match.
export const NEWS_RULES = [
  {
    re: /\b(amazon|aws|amzn|jassy|amazon prime|prime video|prime day)\b/i,
    tickers: ["AMZN"],
    why: "Amazon news can move AMZN.",
  },
  {
    re: /\b(anthropic|claude)\b/i,
    tickers: ["ANT"],
    why: "Anthropic news can move ANT.",
  },
  {
    re: /\b(micron|memory chips?|memory maker|dram|nand|hbm|semiconductors?|chipmakers?|chip stocks?|chip sector|ai chips?|silicon wafers?)\b/i,
    tickers: ["MU", "ANT"],
    why: "Chip and AI-hardware news can move MU and ANT.",
  },
  {
    re: /\b(take-?two|ttwo|gta|grand theft auto|2k games|rockstar games)\b/i,
    tickers: ["TTWO"],
    why: "Take-Two and game-sales news can move TTWO.",
  },
  {
    re: /\bvisa\b/i,
    unless: /\b(travel|tourist|tourists|travelers?|entry|entries|waiver|passport|immigration|student|work visa|h-1b)\b/i,
    tickers: ["V"],
    why: "Visa Inc. and payments news can move V.",
  },
  {
    re: /\b(mastercard|payment networks?|credit card spending|consumer spending|card spending)\b/i,
    tickers: ["V"],
    why: "Consumer spending and payments news can move V.",
  },
  {
    re: /\b(fed|federal reserve|rate cut|interest rates?|inflation|cpi|jobs report|treasury yields?|powell)\b/i,
    tickers: ["*"],
    why: "Rate and inflation news can move all of your stocks, and tech most of all.",
  },
  {
    re: /\b(ai|artificial intelligence|ai models?|data centers?|chatbots?|openai|llm)\b/i,
    tickers: ["ANT", "AMZN", "MU"],
    why: "AI news can move ANT, AMZN (AWS) and MU (memory chips).",
  },
  {
    re: /\b(tariffs?|trade war|china export|export controls?)\b/i,
    tickers: ["MU", "AMZN", "ANT"],
    why: "Trade rules can affect chip and tech supply chains.",
  },
  {
    re: /\b(holiday (?:shopping|sales|spending|retail)|retail sales|consumer confidence|back-to-school)\b/i,
    tickers: ["AMZN", "V", "TTWO"],
    why: "Consumer demand news can change sales for Amazon, Visa and Take-Two.",
  },
  {
    re: /\b(stock market|s&p 500|nasdaq|dow jones|sell-?off|market rally|wall street|earnings season)\b/i,
    tickers: ["*"],
    why: "Overall market moves affect all holdings.",
  },
];

export function esc(s) {
  return String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

export function money(n, digits = 2) {
  const v = Number(n);
  if (!Number.isFinite(v)) return "n/a";
  const sign = v < 0 ? "-" : "";
  return `${sign}$${Math.abs(v).toLocaleString("en-US", { minimumFractionDigits: digits, maximumFractionDigits: digits })}`;
}

export function pct(n, digits = 2) {
  const v = Number(n);
  if (!Number.isFinite(v)) return "n/a";
  const sign = v > 0 ? "+" : "";
  return `${sign}${v.toFixed(digits)}%`;
}

export function decodeEntities(s) {
  return String(s)
    .replace(/<!\[CDATA\[|\]\]>/g, "")
    .replace(/<[^>]+>/g, " ")
    .replace(/&#(\d+);/g, (_, d) => String.fromCharCode(Number(d)))
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCharCode(parseInt(h, 16)))
    .replace(/&quot;/g, '"')
    .replace(/&apos;|&#39;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&nbsp;/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function parseRss(xml, source) {
  const items = [];
  const blocks = xml.match(/<item[\s>][\s\S]*?<\/item>/gi) || [];
  for (const block of blocks) {
    const pick = (tag) => {
      const m = block.match(new RegExp(`<${tag}[^>]*>([\\s\\S]*?)<\\/${tag}>`, "i"));
      return m ? decodeEntities(m[1]) : "";
    };
    const title = pick("title");
    if (!title) continue;
    const pub = pick("pubDate");
    let date = pub ? new Date(pub) : null;
    if (date && Number.isNaN(date.getTime())) date = null;
    items.push({ source, title, link: pick("link"), description: pick("description").slice(0, 300), date });
  }
  return items;
}

export function matchNews(item, tickers) {
  const text = `${item.title} ${item.description}`;
  const hits = [];
  for (const rule of NEWS_RULES) {
    if (!rule.re.test(text)) continue;
    if (rule.unless && rule.unless.test(text)) continue;
    for (const t of rule.tickers) {
      const key = t === "*" ? "ALL" : t;
      if (key !== "ALL" && !tickers.includes(key)) continue;
      if (!hits.some((h) => h.ticker === key)) hits.push({ ticker: key, why: rule.why });
    }
  }
  return hits;
}

export function daysUntil(dateStr, now = new Date()) {
  if (!dateStr) return null;
  const d = String(dateStr).slice(0, 10);
  const target = Date.parse(`${d}T00:00:00Z`);
  if (!Number.isFinite(target)) return null;
  const today = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  return Math.round((target - today) / 86400000);
}

export function isUsMarketOpen(date = new Date()) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York",
    weekday: "short",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(date);
  const get = (type) => parts.find((p) => p.type === type)?.value;
  const weekday = get("weekday");
  if (weekday === "Sat" || weekday === "Sun") return false;
  const mins = Number(get("hour")) * 60 + Number(get("minute"));
  return mins >= 9 * 60 + 30 && mins < 16 * 60;
}

// ---- Portfolio inputs ----

export function validatePortfolio(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("Portfolio data must be a JSON object.");
  }
  if (!Array.isArray(raw.holdings) || raw.holdings.length === 0) {
    throw new Error("Portfolio must contain at least one stock in holdings.");
  }
  const holdings = raw.holdings.map((h, i) => {
    const symbol = String(h?.symbol || "").trim().toUpperCase();
    if (!symbol) throw new Error(`Holding ${i + 1} has no symbol.`);
    const quantity = Number(h.quantity);
    if (!Number.isFinite(quantity) || quantity <= 0) throw new Error(`${symbol} quantity must be a positive number.`);
    const purchasePrice = Number(h.purchasePrice);
    if (!Number.isFinite(purchasePrice) || purchasePrice < 0) throw new Error(`${symbol} purchasePrice must be a number.`);
    let lastPrice = Number(h.lastPrice);
    if (!Number.isFinite(lastPrice) || lastPrice <= 0) lastPrice = purchasePrice;
    const stopLoss = h.stopLoss === null || h.stopLoss === undefined ? null : Number(h.stopLoss);
    if (stopLoss !== null && (!Number.isFinite(stopLoss) || stopLoss <= 0)) {
      throw new Error(`${symbol} stopLoss must be a positive number or null.`);
    }
    return {
      ...h,
      symbol,
      name: h.name || symbol,
      type: h.type || "Stock",
      quantity,
      purchasePrice,
      lastPrice,
      stopLoss,
    };
  });
  const cash = Number(raw.cash);
  if (!Number.isFinite(cash) || cash < 0) throw new Error("cash must be a number of zero or more.");
  const options = raw.options ?? [];
  const shorts = raw.shorts ?? [];
  if (!Array.isArray(options)) throw new Error("options must be a list.");
  if (!Array.isArray(shorts)) throw new Error("shorts must be a list.");
  return { ...raw, cash, holdings, options, shorts };
}

export function normalizeOption(o, index = 0) {
  const underlyingSymbol = String(o.underlyingSymbol || o.symbol || o.ticker || o.underlying || "")
    .trim()
    .toUpperCase();
  const rawType = String(o.optionType || o.type || o.callPut || (o.isCall ? "call" : o.isPut ? "put" : "")).toLowerCase();
  const optionType = rawType.includes("call") || rawType.startsWith("c") ? "call" : rawType.includes("put") || rawType.startsWith("p") ? "put" : "unknown";
  const strikeRaw = Number(o.strike ?? o.strikePrice ?? o.strike_price);
  const strike = Number.isFinite(strikeRaw) && strikeRaw > 0 ? strikeRaw : null;
  const expiryRaw = String(o.expiry || o.expirationDate || o.expiration || o.expires || o.expiryDate || "").slice(0, 10);
  const expiry = /^\d{4}-\d{2}-\d{2}$/.test(expiryRaw) ? expiryRaw : null;
  const quantityRaw = Number(o.quantity ?? o.contracts ?? o.qty ?? 0);
  const quantity = Number.isFinite(quantityRaw) ? Math.abs(quantityRaw) : 0;
  const purchaseRaw = Number(o.purchasePrice ?? o.averagePrice ?? o.avgPrice ?? o.buyPrice ?? 0);
  const purchasePrice = Number.isFinite(purchaseRaw) && purchaseRaw > 0 ? purchaseRaw : 0;
  const lastRaw = Number(o.lastPrice ?? o.currentPrice ?? o.markPrice ?? o.price);
  const lastPrice = Number.isFinite(lastRaw) && lastRaw > 0 ? lastRaw : purchasePrice;
  const multiplierRaw = Number(o.multiplier ?? 100);
  const multiplier = Number.isFinite(multiplierRaw) && multiplierRaw > 0 ? multiplierRaw : 100;
  const stopRaw = o.stopLoss === null || o.stopLoss === undefined ? null : Number(o.stopLoss);
  const stopLoss = stopRaw !== null && Number.isFinite(stopRaw) && stopRaw > 0 ? stopRaw : null;
  return {
    index,
    kind: "option",
    symbol: underlyingSymbol || `OPTION${index + 1}`,
    underlyingSymbol: underlyingSymbol || null,
    optionSymbol: o.optionSymbol || o.contractSymbol || null,
    optionType,
    strike,
    expiry,
    quantity,
    purchasePrice,
    lastPrice,
    multiplier,
    stopLoss,
    name: o.name || o.description || `${underlyingSymbol || "Option"} ${optionType.toUpperCase()} ${strike ?? "?"} exp ${expiry || "?"}`,
  };
}

export function normalizeShort(s) {
  const symbol = String(s.symbol || s.ticker || "").trim().toUpperCase();
  const quantityRaw = Number(s.quantity ?? s.shares ?? s.qty ?? 0);
  const quantity = Number.isFinite(quantityRaw) ? Math.abs(quantityRaw) : 0;
  const purchaseRaw = Number(s.purchasePrice ?? s.averagePrice ?? s.avgPrice ?? s.salePrice ?? 0);
  const purchasePrice = Number.isFinite(purchaseRaw) && purchaseRaw > 0 ? purchaseRaw : 0;
  const lastRaw = Number(s.lastPrice ?? s.currentPrice ?? s.price);
  const lastPrice = Number.isFinite(lastRaw) && lastRaw > 0 ? lastRaw : purchasePrice;
  const stopRaw = s.stopLoss === null || s.stopLoss === undefined ? null : Number(s.stopLoss);
  const stopLoss = stopRaw !== null && Number.isFinite(stopRaw) && stopRaw > 0 ? stopRaw : null;
  return {
    kind: "short",
    symbol,
    name: s.name || symbol,
    type: "Short",
    quantity,
    purchasePrice,
    lastPrice,
    stopLoss,
  };
}

export function optionLabel(o) {
  const type = o.optionType === "call" ? "Call" : o.optionType === "put" ? "Put" : "Option";
  const strike = o.strike !== null ? `$${o.strike}` : "?";
  const expiry = o.expiry || "?";
  return `${o.symbol} ${strike} ${type} ${expiry}`;
}

// ---- Evaluation ----

function addTrendNotes(quote, notes) {
  if (!quote.ok) return;
  if (quote.ma50 && quote.ma200) {
    if (quote.price > quote.ma50 && quote.ma50 > quote.ma200) notes.push("Uptrend: price is above the 50-day and 200-day averages.");
    else if (quote.price < quote.ma50 && quote.ma50 < quote.ma200) notes.push("Downtrend: price is below the 50-day and 200-day averages.");
    else notes.push("Mixed trend: price is between or near its 50-day and 200-day averages.");
  }
  if (quote.high52 && quote.low52 && quote.high52 > quote.low52) {
    const pos = ((quote.price - quote.low52) / (quote.high52 - quote.low52)) * 100;
    notes.push(`Sits ${pos.toFixed(0)}% of the way from its 52-week low (${money(quote.low52)}) to its high (${money(quote.high52)}).`);
  }
  if (quote.mom3m !== null && quote.mom3m !== undefined) notes.push(`3-month price change: ${pct(quote.mom3m, 1)}.`);
  if (quote.ma50 && quote.ma200 === null) notes.push("Not enough price history yet for the 200-day average.");
}

function earningsNote(earnings) {
  if (!earnings || !earnings.date) return null;
  const d = earnings.daysUntil;
  const when = d === null || d === undefined ? "" : d < 0 ? ` (${Math.abs(d)} day(s) ago)` : d === 0 ? " (today)" : ` (in ${d} day(s))`;
  return `Next earnings date: ${earnings.date}${earnings.isEstimate ? " (estimated)" : ""}${when}.`;
}

export function evaluateHolding(h, totalValue, quote, earnings = null) {
  const price = quote.ok ? quote.price : h.lastPrice;
  const value = price * h.quantity;
  const gainPct = h.purchasePrice > 0 ? ((price - h.purchasePrice) / h.purchasePrice) * 100 : 0;
  const weight = totalValue > 0 ? (value / totalValue) * 100 : 0;
  const notes = [];
  const actions = [];

  if (quote.ok) {
    addTrendNotes(quote, notes);
  } else {
    notes.push(`Live quote failed (${quote.error || "unknown error"}); using the saved snapshot price ${money(h.lastPrice)}.`);
  }
  const en = earningsNote(earnings);
  if (en) notes.push(en);

  if (weight >= 25) actions.push(`Large position at ${weight.toFixed(1)}% of holdings. Consider trimming to about 20% to cut single-stock risk.`);
  if (gainPct >= 25 && quote.ok && quote.ma50 && quote.price > quote.ma50)
    actions.push(`Big winner (${pct(gainPct, 1)}) still in an uptrend. Consider holding and protecting it with a stop-loss about 10% below the current price (${money(quote.price * 0.9)}).`);
  else if (gainPct >= 25) actions.push(`Big winner (${pct(gainPct, 1)}). Consider taking part of the profit, since momentum has cooled.`);
  if (gainPct <= -15 && quote.ok && quote.ma50 && quote.price < quote.ma50)
    actions.push(`Down ${Math.abs(gainPct).toFixed(1)}% from your cost and below its 50-day average. Consider selling, or set a hard stop-loss to limit more loss.`);
  else if (gainPct <= -15)
    actions.push(`Down ${Math.abs(gainPct).toFixed(1)}% from your cost, but the trend is not clearly negative. Consider holding and watching the next earnings report.`);
  if (actions.length === 0) actions.push("No strong signal today. Keep holding and review after the next earnings report.");
  if (typeof h.stopLoss === "number") notes.push(`Stop-loss level set at ${money(h.stopLoss)}.`);

  return { ...h, kind: "stock", quote, price, value, gainPct, weight, notes, actions, earnings: earnings || null };
}

export function evaluateOption(o, optionQuote, underlyingQuote, accountValue = 0) {
  const liveOption = Boolean(optionQuote?.ok && Number.isFinite(optionQuote.price) && optionQuote.price > 0);
  const price = liveOption ? optionQuote.price : o.lastPrice;
  const priceSource = liveOption ? "live" : "snapshot";
  const value = price * o.multiplier * o.quantity;
  const gainPct = o.purchasePrice > 0 ? ((price - o.purchasePrice) / o.purchasePrice) * 100 : 0;
  const weight = accountValue > 0 ? (value / accountValue) * 100 : 0;
  const notes = [];
  const actions = [];

  if (!liveOption) notes.push(`Live option quote is not available; using the snapshot option price ${money(price)}.`);
  else if (typeof optionQuote.dayChangePct === "number") notes.push(`Option price changed ${pct(optionQuote.dayChangePct)} in the latest session.`);

  if (underlyingQuote?.ok) {
    if (o.strike !== null && o.optionType !== "unknown") {
      const intrinsic = o.optionType === "call" ? Math.max(0, underlyingQuote.price - o.strike) : Math.max(0, o.strike - underlyingQuote.price);
      const state = intrinsic > 0 ? "in the money" : underlyingQuote.price === o.strike ? "at the money" : "out of the money";
      notes.push(`Underlying ${o.symbol} is ${money(underlyingQuote.price)}. This ${o.optionType} has strike ${money(o.strike)} and is ${state}.`);
    } else if (o.optionType === "unknown") {
      notes.push("Option type (call or put) is missing from the snapshot.");
    } else if (o.strike === null) {
      notes.push("Strike price is missing from the snapshot.");
    }
  } else if (underlyingQuote && !underlyingQuote.ok) {
    notes.push("Live quote for the underlying stock failed; option moneyness could not be checked.");
  } else if (o.underlyingSymbol) {
    notes.push("No live quote for the underlying stock was loaded.");
  }

  if (o.expiry) {
    const d = daysUntil(o.expiry);
    if (d !== null) {
      notes.push(`Expires on ${o.expiry}${d >= 0 ? ` (in ${d} day(s))` : ` (${Math.abs(d)} day(s) ago)`}.`);
      if (d >= 0 && d <= 14) actions.push(`Expires in ${d} day(s). Close it, or accept the risk of expiry or exercise.`);
    }
  }

  if (o.purchasePrice > 0 && gainPct <= -50) actions.push(`Down ${Math.abs(gainPct).toFixed(1)}% from your buy price. Consider closing it to limit more loss.`);
  else if (gainPct >= 100) actions.push(`Up ${gainPct.toFixed(1)}%. Consider taking profit or protecting the gain.`);
  if (weight >= 5) actions.push(`Large option position at ${weight.toFixed(1)}% of the account. Consider trimming.`);
  if (actions.length === 0) actions.push("No strong signal today. Watch the expiry date and price.");
  if (o.stopLoss !== null) notes.push(`Stop-loss level set at ${money(o.stopLoss)}.`);

  return {
    ...o,
    kind: "option",
    price,
    priceSource,
    value,
    gainPct,
    weight,
    notes,
    actions,
    quote: optionQuote || { ok: false, error: "no quote" },
    underlyingQuote: underlyingQuote || { ok: false, error: "no quote" },
  };
}

export function evaluateShort(s, quote, accountValue = 0) {
  const price = quote.ok ? quote.price : s.lastPrice;
  const exposure = price * s.quantity;
  const value = -exposure;
  const gain = (s.purchasePrice - price) * s.quantity;
  const gainPct = s.purchasePrice > 0 ? ((s.purchasePrice - price) / s.purchasePrice) * 100 : 0;
  const weight = accountValue > 0 ? (exposure / accountValue) * 100 : 0;
  const notes = [];
  const actions = [];

  notes.push("Short position: you profit when the price falls, and lose when the price rises.");
  if (quote.ok) addTrendNotes(quote, notes);
  else notes.push(`Live quote failed (${quote.error || "unknown error"}); using the saved snapshot price ${money(s.lastPrice)}.`);

  if (s.stopLoss !== null && quote.ok) {
    if (price >= s.stopLoss) actions.push(`At or above your short stop-loss ${money(s.stopLoss)}. Consider covering now.`);
    if (gainPct <= -15) actions.push(`Down ${Math.abs(gainPct).toFixed(1)}% on the short. Consider closing it to limit loss.`);
  } else if (gainPct <= -15) {
    actions.push(`Down ${Math.abs(gainPct).toFixed(1)}% on the short. Consider closing it to limit loss.`);
  }
  if (gainPct >= 25 && quote.ok && quote.ma50 && price < quote.ma50) {
    actions.push(`Up ${gainPct.toFixed(1)}% on the short and the price is still below its 50-day average. Consider taking profit.`);
  } else if (gainPct >= 25) {
    actions.push(`Up ${gainPct.toFixed(1)}% on the short. Consider taking profit.`);
  }
  if (weight >= 10) actions.push(`Large short exposure at ${weight.toFixed(1)}% of the account. Losses can grow without a fixed limit.`);
  if (s.stopLoss === null && quote.ok) actions.push(`Set a stop-loss above the current price (${money(price * 1.1)}) to limit loss.`);
  if (actions.length === 0) actions.push("No strong signal today. Keep watching the stop-loss level.");
  if (s.stopLoss !== null) notes.push(`Stop-loss level set at ${money(s.stopLoss)}.`);

  return { ...s, kind: "short", quote, price, value, exposure, gain, gainPct, weight, notes, actions };
}

export function computeAccountValue({ stockValue = 0, optionsValue = 0, shortValue = 0, cash = 0 }) {
  const stocks = Number(stockValue) || 0;
  const options = Number(optionsValue) || 0;
  const shorts = Number(shortValue) || 0;
  const cashNum = Number(cash) || 0;
  return {
    stockValue: stocks,
    optionsValue: options,
    shortValue: shorts,
    holdingsValue: stocks + options + shorts,
    accountValue: stocks + options + shorts + cashNum,
  };
}

// ---- Alerts ----

export function buildAlerts(holdings, options = [], shorts = []) {
  const alerts = [];
  const stopLevel = 1 + NEAR_STOP_PCT / 100;

  for (const h of holdings) {
    if (!h.quote.ok) continue;
    if (Math.abs(h.quote.dayChangePct) > MOVE_ALERT_PCT) {
      alerts.push({
        scope: "stock",
        kind: "move",
        symbol: h.symbol,
        text: `Moved ${pct(h.quote.dayChangePct)} in the latest session (more than ${MOVE_ALERT_PCT}%).`,
      });
    }
    if (typeof h.stopLoss === "number") {
      if (h.price <= h.stopLoss) {
        alerts.push({
          scope: "stock",
          kind: "stop",
          symbol: h.symbol,
          text: `Price ${money(h.price)} is at or below your stop-loss level ${money(h.stopLoss)}.`,
        });
      } else if (h.price <= h.stopLoss * stopLevel) {
        alerts.push({
          scope: "stock",
          kind: "near-stop",
          symbol: h.symbol,
          text: `Price ${money(h.price)} is within ${NEAR_STOP_PCT}% of your stop-loss level ${money(h.stopLoss)}.`,
        });
      }
    }
    if (h.earnings && h.earnings.date && h.earnings.daysUntil !== null && h.earnings.daysUntil !== undefined) {
      if (h.earnings.daysUntil >= 0 && h.earnings.daysUntil <= EARNINGS_SOON_DAYS) {
        const when = h.earnings.daysUntil === 0 ? "today" : `in ${h.earnings.daysUntil} day(s)`;
        alerts.push({
          scope: "stock",
          kind: "earnings",
          symbol: h.symbol,
          text: `Earnings date is ${h.earnings.date}${h.earnings.isEstimate ? " (estimated)" : ""} (${when}).`,
        });
      }
    }
  }

  for (const o of options) {
    if (o.expiry) {
      const d = daysUntil(o.expiry);
      if (d !== null && d >= 0 && d <= 7) {
        alerts.push({
          scope: "option",
          kind: "expiry",
          symbol: optionLabel(o),
          text: `Option expires in ${d} day(s) on ${o.expiry}.`,
        });
      }
    }
    if (typeof o.stopLoss === "number" && o.priceSource !== "missing" && o.price <= o.stopLoss) {
      alerts.push({
        scope: "option",
        kind: "stop",
        symbol: optionLabel(o),
        text: `Option price ${money(o.price)} is at or below your stop-loss level ${money(o.stopLoss)}.`,
      });
    }
  }

  for (const s of shorts) {
    if (!s.quote.ok) continue;
    if (Math.abs(s.quote.dayChangePct) > MOVE_ALERT_PCT) {
      alerts.push({
        scope: "short",
        kind: "move",
        symbol: s.symbol,
        text: `Short moved ${pct(s.quote.dayChangePct)} in the latest session (more than ${MOVE_ALERT_PCT}%).`,
      });
    }
    if (typeof s.stopLoss === "number") {
      if (s.price >= s.stopLoss) {
        alerts.push({
          scope: "short",
          kind: "stop",
          symbol: s.symbol,
          text: `Price ${money(s.price)} is at or above your short stop-loss level ${money(s.stopLoss)}.`,
        });
      } else if (s.price >= s.stopLoss * (1 - NEAR_STOP_PCT / 100)) {
        alerts.push({
          scope: "short",
          kind: "near-stop",
          symbol: s.symbol,
          text: `Price ${money(s.price)} is within ${NEAR_STOP_PCT}% below your short stop-loss level ${money(s.stopLoss)}.`,
        });
      }
    }
  }

  return alerts.map((a) => ({ ...a, id: `${a.scope}:${a.symbol}:${a.kind}` }));
}

// ---- History ----

export function buildHistoryEntry({ date, generatedAt, accountValue, stockValue, optionsValue, shortValue, cash }) {
  return {
    date,
    generatedAt,
    accountValue,
    stockValue,
    optionsValue,
    shortValue,
    cash,
  };
}

export function updateHistory(history, entry) {
  const map = new Map();
  for (const e of Array.isArray(history) ? history : []) {
    if (e && e.date && Number.isFinite(Number(e.accountValue))) {
      map.set(String(e.date).slice(0, 10), {
        date: String(e.date).slice(0, 10),
        generatedAt: e.generatedAt || null,
        accountValue: Number(e.accountValue),
        stockValue: Number(e.stockValue) || 0,
        optionsValue: Number(e.optionsValue) || 0,
        shortValue: Number(e.shortValue) || 0,
        cash: Number(e.cash) || 0,
      });
    }
  }
  const d = String(entry.date).slice(0, 10);
  map.set(d, { ...entry, date: d, accountValue: Number(entry.accountValue) });
  return [...map.values()].sort((a, b) => a.date.localeCompare(b.date)).slice(-365);
}

export function summarizeHistory(history, currentDate) {
  const entries = (Array.isArray(history) ? history : [])
    .filter((e) => e && e.date && Number.isFinite(Number(e.accountValue)))
    .map((e) => ({ ...e, accountValue: Number(e.accountValue) }))
    .sort((a, b) => a.date.localeCompare(b.date));
  if (entries.length === 0) return null;
  const current = entries.find((e) => e.date === currentDate) || entries[entries.length - 1];
  const index = entries.indexOf(current);
  const first = entries[0];
  const previous = index > 0 ? entries[index - 1] : null;
  const peak = entries.reduce((best, e) => (e.accountValue > best.accountValue ? e : best), entries[0]);
  const changeSinceFirst = current.accountValue - first.accountValue;
  const changeSinceFirstPct = first.accountValue > 0 ? (changeSinceFirst / first.accountValue) * 100 : 0;
  const changeFromPrevious = previous ? current.accountValue - previous.accountValue : null;
  const changeFromPreviousPct = previous && previous.accountValue > 0 ? (changeFromPrevious / previous.accountValue) * 100 : null;
  const fallFromPeakPct = peak.accountValue > 0 ? ((current.accountValue - peak.accountValue) / peak.accountValue) * 100 : 0;
  const rows = entries.slice(-10).map((e) => {
    const i = entries.indexOf(e);
    const prev = i > 0 ? entries[i - 1] : null;
    const changePct = prev && prev.accountValue > 0 ? ((e.accountValue - prev.accountValue) / prev.accountValue) * 100 : null;
    return { ...e, changePct };
  });
  return {
    entries,
    current,
    first,
    previous,
    peak,
    rows,
    changeSinceFirst,
    changeSinceFirstPct,
    changeFromPrevious,
    changeFromPreviousPct,
    fallFromPeakPct,
  };
}
