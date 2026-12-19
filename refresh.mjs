// Refresh the private Investopedia snapshot.
// Signs in to the Investopedia Stock Simulator with a one-time email code,
// reads the portfolio through the simulator GraphQL API, and writes
// .state/portfolio.json. The workflow saves that file in a private Actions cache.
//
// Required secret: GMAIL_APP_PASSWORD (a Google app password for the Gmail account
// that receives the Investopedia sign-in code).
// Optional secrets: GMAIL_ADDRESS, INVEST_EMAIL, PORTFOLIO_JSON, PORTFOLIO_ID.

import { chromium } from "playwright";
import { ImapFlow } from "imapflow";
import { simpleParser } from "mailparser";
import { readFile, writeFile, mkdir, rename, rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { validatePortfolio } from "./lib.mjs";
import { buildSnapshot, extractVerificationCode, mergeStopLossSources } from "./refresh-lib.mjs";

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const STATE_DIR = path.join(ROOT, ".state");
const SNAPSHOT_FILE = path.join(STATE_DIR, "portfolio.json");
const LOCAL_FILE = path.join(ROOT, "portfolio.json");
const DEFAULT_EMAIL = "girishshenoy232@gmail.com";

const GMAIL_ADDRESS = (process.env.GMAIL_ADDRESS || process.env.GMAIL_EMAIL || DEFAULT_EMAIL).trim();
const INVEST_EMAIL = (process.env.INVESTOPEDIA_EMAIL || process.env.INVEST_EMAIL || GMAIL_ADDRESS).trim();
const GMAIL_APP_PASSWORD = (process.env.GMAIL_APP_PASSWORD || "").replace(/\s+/g, "").trim();

const SUMMARY_QUERY = `query PortfolioSummary($portfolioId: String!) {
  readPortfolio(portfolioId: $portfolioId) {
    ... on Portfolio {
      summary {
        accountValue
        annualReturn
        buyingPower
        cash
        dayGainDollar
        dayGainPercent
      }
    }
    ... on PortfolioErrorResponse {
      errorMessages
    }
  }
}`;

const STOCK_QUERY = `query StockHoldings($portfolioId: String!, $holdingType: HoldingType!) {
  readPortfolio(portfolioId: $portfolioId) {
    ... on PortfolioErrorResponse {
      errorMessages
    }
    ... on Portfolio {
      holdings(type: $holdingType) {
        ... on CategorizedHoldingsErrorResponse {
          errorMessages
        }
        ... on CategorizedStockHoldings {
          holdingsSummary {
            marketValue
            dayGainDollar
            dayGainPercent
            totalGainDollar
            totalGainPercent
          }
          executedTrades {
            symbol
            quantity
            purchasePrice
            marketValue
            totalGainDollar
            totalGainPercent
            stock {
              ... on Stock {
                symbol
                description
                technical {
                  lastPrice
                }
              }
            }
          }
        }
      }
    }
  }
}`;

const OPTION_QUERY = `query OptionHoldings($portfolioId: String!) {
  readPortfolio(portfolioId: $portfolioId) {
    ... on PortfolioErrorResponse {
      errorMessages
    }
    ... on Portfolio {
      holdings(type: OPTIONS) {
        ... on HoldingsErrorResponse {
          errorMessages
        }
        ... on CategorizedHoldingsErrorResponse {
          errorMessages
        }
        ... on CategorizedOptionHoldings {
          holdingsSummary {
            marketValue
            dayGainDollar
            dayGainPercent
            totalGainDollar
            totalGainPercent
          }
          executedTrades {
            option {
              ... on SymbolNotFoundResponse {
                errorMessages
              }
              ... on InvalidSymbolResponse {
                errorMessages
              }
              ... on Option {
                symbol
                isPut
                lastPrice
                expirationDate
                strikePrice
                stock {
                  ... on Stock {
                    symbol
                    description
                    technical {
                      lastPrice
                    }
                  }
                }
              }
            }
            quantity
            purchasePrice
            marketValue
            dayGainDollar
            dayGainPercent
            totalGainDollar
            totalGainPercent
          }
        }
      }
    }
  }
}`;

const ACTIVE_GAMES_QUERY = `query MyActiveGames {
  readUserPortfolios(input: { filter: ACTIVE }) {
    ... on UserDoesNotExistError {
      errorMessages
    }
    ... on UserPortfoliosError {
      errorMessages
    }
    ... on PagedPortfolioList {
      list {
        id
      }
    }
  }
}`;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function tryReadSnapshot(file) {
  try {
    const raw = await readFile(file, "utf8");
    if (!raw.trim()) return null;
    return validatePortfolio(JSON.parse(raw));
  } catch (err) {
    if (err.code === "ENOENT") return null;
    console.warn(`Ignoring invalid local snapshot (${path.basename(file)}): ${err.message}`);
    return null;
  }
}

async function tryReadInlineSnapshot() {
  const inline = process.env.PORTFOLIO_JSON;
  if (!inline || !inline.trim()) return null;
  try {
    return validatePortfolio(JSON.parse(inline));
  } catch (err) {
    console.warn(`Ignoring invalid PORTFOLIO_JSON secret: ${err.message}`);
    return null;
  }
}

function graphqlErrorText(payload) {
  if (!payload) return "";
  if (Array.isArray(payload.errorMessages) && payload.errorMessages.length) return payload.errorMessages.join("; ");
  return "";
}

function readPortfolioData(json) {
  if (json?.errors?.length) {
    throw new Error(`Investopedia GraphQL error: ${json.errors.map((e) => e.message || "unknown").join("; ")}`);
  }
  const portfolio = json?.data?.readPortfolio;
  if (!portfolio) throw new Error("Investopedia GraphQL response has no portfolio.");
  const error = graphqlErrorText(portfolio);
  if (error) throw new Error(`Investopedia portfolio error: ${error}`);
  return portfolio;
}

function readTrades(json, label) {
  const portfolio = readPortfolioData(json);
  const holdings = portfolio.holdings;
  if (!holdings) throw new Error(`Investopedia GraphQL response has no ${label} holdings.`);
  const error = graphqlErrorText(holdings);
  if (error) throw new Error(`Investopedia ${label} holdings error: ${error}`);
  if (!Array.isArray(holdings.executedTrades)) {
    throw new Error(`Investopedia GraphQL response has no ${label} executedTrades.`);
  }
  return holdings.executedTrades;
}

async function waitFor(page, predicate, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      if (await predicate()) return;
    } catch {
      // The page may still be navigating.
    }
    await page.waitForTimeout(1000);
  }
  let detail = "";
  try {
    const text = (await page.locator("body").innerText().catch(() => "")).replace(/\s+/g, " ").trim().slice(0, 300);
    detail = ` URL: ${page.url()}. Page text: ${text || "(empty)"}`;
  } catch {
    // Ignore page read errors while reporting the timeout.
  }
  throw new Error(`Timed out waiting for ${label}.${detail}`);
}

async function bodyText(page) {
  return (await page.locator("body").innerText().catch(() => "")).replace(/\s+/g, " ").trim();
}

async function signIn(page) {
  console.log("Opening Investopedia sign-in.");
  await page.goto("https://www.investopedia.com/simulator/portfolio", {
    waitUntil: "domcontentloaded",
    timeout: 60000,
  });

  // Wait past any challenge or redirect to the Keycloak page.
  let needsEmail = false;
  await waitFor(
    page,
    async () => {
      const url = page.url();
      if (url.includes("auth.investopedia.com")) {
        if (await page.locator("#username").isVisible().catch(() => false)) {
          needsEmail = true;
          return true;
        }
        const btn = page.getByText("CONTINUE WITH EMAIL", { exact: false }).filter({ visible: true }).first();
        if (await btn.count()) return true;
      }
      if (url.startsWith("https://www.investopedia.com/simulator") && !url.includes("/api/auth")) {
        const text = await bodyText(page);
        if (/ACCOUNT VALUE/i.test(text)) return true;
      }
      return false;
    },
    90000,
    "the Investopedia login page"
  );

  // If the page is already signed in, skip the email step.
  if (!needsEmail && !page.url().includes("auth.investopedia.com")) {
    return;
  }

  if (!needsEmail) {
    const emailButton = page.getByText("CONTINUE WITH EMAIL", { exact: false }).filter({ visible: true }).first();
    await emailButton.click({ timeout: 20000 });
    try {
      await page.waitForSelector("#username", { state: "visible", timeout: 30000 });
    } catch {
      const controls = await page
        .locator("input, button, a")
        .evaluateAll((els) =>
          els
            .filter((e) => {
              const r = e.getBoundingClientRect();
              const s = getComputedStyle(e);
              return r.width > 0 && r.height > 0 && s.visibility !== "hidden" && s.display !== "none";
            })
            .slice(0, 15)
            .map((e) => `${e.tagName}#${e.id}.${String(e.className).slice(0, 40)}[${e.type || ""}] "${(e.innerText || e.value || e.placeholder || "").trim().replace(/\s+/g, " ").slice(0, 40)}"`)
        )
        .catch(() => []);
      const text = await bodyText(page);
      throw new Error(
        `The email sign-in field did not show. URL: ${page.url()}. Text: ${text.slice(0, 300)}. Controls: ${controls.join(" | ")}`
      );
    }
  }

  await page.locator("#username").fill(INVEST_EMAIL);
  await page.locator("#kc-login").click();

  console.log("Waiting for the sign-in code page.");
  await waitFor(
    page,
    async () => {
      if (await page.locator("#code0").count()) return true;
      const text = await bodyText(page);
      return /Check your email/i.test(text);
    },
    60000,
    "the Investopedia code page"
  );
}

async function getVerificationCode(sinceMs, timeoutMs = 150000) {
  const client = new ImapFlow({
    host: "imap.gmail.com",
    port: 993,
    secure: true,
    auth: { user: GMAIL_ADDRESS, pass: GMAIL_APP_PASSWORD },
    logger: false,
  });

  try {
    await client.connect();
  } catch (err) {
    throw new Error(
      `Gmail IMAP sign-in failed. Check that GMAIL_APP_PASSWORD is a valid Google app password and that IMAP is allowed. (${err.message})`
    );
  }

  try {
    await client.mailboxOpen("INBOX");
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      let uids = [];
      try {
        uids = await client.search(
          { since: new Date(sinceMs - 60000), from: "no-reply@auth.investopedia.com" },
          { uid: true }
        );
      } catch {
        uids = [];
      }

      for (const uid of [...uids].reverse()) {
        const message = await client.fetchOne(uid, { source: true }, { uid: true });
        if (!message?.source) continue;
        const parsed = await simpleParser(message.source);
        const receivedMs = parsed.date?.getTime?.() || 0;
        if (!receivedMs || receivedMs < sinceMs - 120000) continue;
        const code = extractVerificationCode({
          subject: parsed.subject || "",
          text: parsed.text || String(parsed.html || ""),
        });
        if (code) return code;
      }
      await sleep(4000);
    }
    throw new Error("Timed out waiting for the Investopedia verification email.");
  } finally {
    await client.logout().catch(() => {});
  }
}

async function submitCode(page) {
  console.log("Waiting for the Investopedia verification email.");
  const requestedAt = Date.now();
  const code = await getVerificationCode(requestedAt);

  console.log("Entering the verification code.");
  for (let i = 0; i < 5; i++) {
    await page.locator(`#code${i}`).fill(code[i]);
  }
  await page.waitForTimeout(300);

  const hidden = await page.locator("#emailCode").inputValue().catch(() => "");
  if (!hidden) {
    await page
      .evaluate((value) => {
        const input = document.querySelector("#emailCode");
        if (input) {
          input.value = value;
          input.dispatchEvent(new Event("input", { bubbles: true }));
        }
      }, code)
      .catch(() => {});
  }

  try {
    await page.locator("#logMeIn").click({ timeout: 10000 });
  } catch (err) {
    if (page.url().includes("auth.investopedia.com")) throw err;
  }
}

async function waitForPortfolioPage(page) {
  await waitFor(
    page,
    async () => {
      const url = page.url();
      if (!url.startsWith("https://www.investopedia.com/simulator")) return false;
      if (url.includes("/api/auth")) return false;
      if (url.includes("auth.investopedia.com")) return false;
      const text = await bodyText(page);
      if (/ACCOUNT VALUE/i.test(text)) return true;
      // The simulator page can load before its data fills in.
      return /PORTFOLIO|HOLDINGS|No Portfolio Information/i.test(text);
    },
    90000,
    "the Investopedia portfolio page after sign-in"
  );
}

async function getAccessToken(page) {
  const result = await page.evaluate(async () => {
    const tokenRes = await fetch("/simulator/api/auth/token", {
      method: "POST",
      credentials: "same-origin",
    });
    if (!tokenRes.ok) {
      return { error: `auth token HTTP ${tokenRes.status}` };
    }
    let tokens;
    try {
      tokens = await tokenRes.json();
    } catch {
      return { error: "auth token response was not JSON" };
    }
    const accessToken = tokens.accessToken || tokens.access_token || tokens.token;
    if (!accessToken) return { error: "auth token response had no access token" };
    return { accessToken };
  });
  if (result.error) throw new Error(`Investopedia request failed: ${result.error}`);
  return result.accessToken;
}

async function graphqlOnce(page, query, variables = {}) {
  const accessToken = await getAccessToken(page);
  const cookies = await page.context().cookies("https://www.investopedia.com").catch(() => []);
  const cookieHeader = cookies.map((c) => `${c.name}=${c.value}`).join("; ");
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 30000);
  let res;
  let text;
  try {
    res = await fetch("https://api.investopedia.com/simulator/graphql", {
      method: "POST",
      signal: ctrl.signal,
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${accessToken}`,
        origin: "https://www.investopedia.com",
        referer: "https://www.investopedia.com/simulator/portfolio",
        ...(cookieHeader ? { cookie: cookieHeader } : {}),
      },
      body: JSON.stringify({ query, variables }),
    });
    text = await res.text();
  } finally {
    clearTimeout(timer);
  }

  let json;
  try {
    json = JSON.parse(text);
  } catch {
    throw new Error(`Investopedia GraphQL HTTP ${res.status}: ${text.slice(0, 200)}`);
  }
  if (res.status !== 200) throw new Error(`Investopedia GraphQL returned HTTP ${res.status}.`);
  return json;
}

async function graphql(page, query, variables = {}) {
  let lastErr;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      return await graphqlOnce(page, query, variables);
    } catch (err) {
      lastErr = err;
      const message = String(err?.message || err);
      if (!/Failed to fetch|NetworkError|HTTP 5\d\d|fetch failed/i.test(message) || attempt === 3) throw err;
      console.warn(`Investopedia request failed (attempt ${attempt}). Retrying.`);
      await sleep(3000 * attempt);
    }
  }
  throw lastErr;
}

async function resolvePortfolioId(page, previous) {
  if (previous?.portfolioId) return String(previous.portfolioId);
  if (process.env.PORTFOLIO_ID) return String(process.env.PORTFOLIO_ID).trim();

  const stored = await page.evaluate(() => localStorage.getItem("portfolioId")).catch(() => null);
  if (stored) return String(stored).trim();

  const json = await graphql(page, ACTIVE_GAMES_QUERY, {});
  if (json?.errors?.length) {
    throw new Error(`Could not read active games: ${json.errors.map((e) => e.message).join("; ")}`);
  }
  const result = json?.data?.readUserPortfolios;
  const error = graphqlErrorText(result);
  if (error) throw new Error(`Could not read active games: ${error}`);
  const id = result?.list?.[0]?.id;
  if (!id) throw new Error("No active Investopedia portfolio was found.");
  return String(id);
}

async function main() {
  if (!GMAIL_APP_PASSWORD) {
    throw new Error(
      "GMAIL_APP_PASSWORD repository secret is not set. Add a Google app password for the Gmail account that receives the Investopedia sign-in code."
    );
  }

  const cachePrevious = await tryReadSnapshot(SNAPSHOT_FILE);
  const secretPrevious = await tryReadInlineSnapshot();
  const previous = mergeStopLossSources(cachePrevious, secretPrevious) || (await tryReadSnapshot(LOCAL_FILE));

  console.log("Opening a headless browser.");
  const browser = await chromium.launch({
    headless: true,
    channel: "chromium",
    args: [
      "--no-sandbox",
      "--disable-dev-shm-usage",
      "--disable-blink-features=AutomationControlled",
    ],
  });

  try {
    const context = await browser.newContext({
      viewport: { width: 1280, height: 800 },
      locale: "en-US",
      timezoneId: "America/New_York",
      userAgent:
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36",
    });
    await context.addInitScript(() => {
      Object.defineProperty(navigator, "webdriver", { get: () => undefined });
    });
    const page = await context.newPage();
    page.setDefaultTimeout(30000);

    await signIn(page);
    if (await page.locator("#code0").count()) {
      await submitCode(page);
      await waitForPortfolioPage(page);
    }

    // Let the portfolio app finish loading and storing its portfolio ID.
    await page.waitForTimeout(2500);
    const portfolioId = await resolvePortfolioId(page, previous);
    console.log("Signed in. Reading the portfolio.");

    const summaryJson = await graphql(page, SUMMARY_QUERY, { portfolioId });
    const stockJson = await graphql(page, STOCK_QUERY, { portfolioId, holdingType: "STOCKS" });
    const shortJson = await graphql(page, STOCK_QUERY, { portfolioId, holdingType: "SHORTS" });
    const optionJson = await graphql(page, OPTION_QUERY, { portfolioId });

    const portfolio = readPortfolioData(summaryJson);
    const summary = portfolio.summary;
    if (!summary) throw new Error("Investopedia summary was missing.");

    const stockTrades = readTrades(stockJson, "stock");
    const shortTrades = readTrades(shortJson, "short");
    const optionTrades = readTrades(optionJson, "option");

    const snapshot = buildSnapshot({
      portfolioId,
      summary,
      stockTrades,
      optionTrades,
      shortTrades,
      previous,
      fetchedAt: new Date().toISOString(),
    });

    await mkdir(STATE_DIR, { recursive: true });
    const tempFile = path.join(STATE_DIR, `.portfolio-${process.pid}.tmp`);
    await writeFile(tempFile, JSON.stringify(snapshot, null, 2) + "\n", "utf8");
    await rename(tempFile, SNAPSHOT_FILE).catch(async (err) => {
      await rm(tempFile, { force: true });
      throw err;
    });

    console.log(
      `Snapshot refreshed: ${snapshot.holdings.length} stock(s), ${snapshot.options.length} option(s), ${snapshot.shorts.length} short(s). Saved .state/portfolio.json.`
    );
  } finally {
    await browser.close().catch(() => {});
  }
}

try {
  await main();
} catch (err) {
  console.error(`ERROR: ${err?.message || err}`);
  process.exitCode = 1;
}
