import { test } from "node:test";
import assert from "node:assert/strict";
import {
  buildSnapshot,
  describeRefreshError,
  extractVerificationCode,
  findVerificationCode,
  mergeStopLossSources,
  nextRefreshTry,
  shouldSkipRetry,
} from "../refresh-lib.mjs";

test("extractVerificationCode reads the 5-digit code from the email subject or body", () => {
  assert.equal(
    extractVerificationCode({ subject: "01580 is your Investopedia verification code", text: "" }),
    "01580"
  );
  assert.equal(
    extractVerificationCode({
      subject: "Investopedia sign-in",
      text: "Return to the login page and enter the code below:\n 48213 \nThanks",
    }),
    "48213"
  );
  assert.equal(extractVerificationCode({ subject: "Portfolio update", text: "No code here" }), null);
});

test("buildSnapshot maps Investopedia trades and preserves stop-loss levels", () => {
  const previous = {
    cash: 1000,
    holdings: [
      { symbol: "AMZN", name: "Amazon.com Inc.", quantity: 10, purchasePrice: 200, lastPrice: 210, stopLoss: 190 },
    ],
    options: [
      {
        symbol: "AMZN",
        underlyingSymbol: "AMZN",
        optionSymbol: "AMZN270115C00250000",
        optionType: "call",
        strike: 250,
        expiry: "2027-01-15",
        quantity: 1,
        purchasePrice: 5,
        lastPrice: 6,
        stopLoss: 2.5,
      },
    ],
    shorts: [{ symbol: "XYZ", name: "Example Co.", quantity: 5, purchasePrice: 50, lastPrice: 48, stopLoss: 55 }],
  };

  const snapshot = buildSnapshot({
    portfolioId: "9222579",
    summary: { accountValue: 5000, cash: 1000, buyingPower: 1000 },
    stockTrades: [
      {
        symbol: "amzn",
        quantity: 10,
        purchasePrice: 200,
        marketValue: 2100,
        stock: { symbol: "AMZN", description: "Amazon.com Inc.", technical: { lastPrice: 210 } },
      },
    ],
    optionTrades: [
      {
        option: {
          symbol: "AMZN270115C00250000",
          isPut: false,
          lastPrice: 7,
          expirationDate: "2027-01-15",
          strikePrice: 250,
          stock: { symbol: "AMZN", description: "Amazon.com Inc.", technical: { lastPrice: 210 } },
        },
        quantity: 1,
        purchasePrice: 5,
        marketValue: 700,
      },
    ],
    shortTrades: [
      {
        symbol: "xyz",
        quantity: 5,
        purchasePrice: 50,
        marketValue: -240,
        stock: { symbol: "XYZ", description: "Example Co.", technical: { lastPrice: 48 } },
      },
    ],
    previous,
    fetchedAt: "2026-12-19T08:00:00.000Z",
  });

  assert.equal(snapshot.portfolioId, "9222579");
  assert.equal(snapshot.cash, 1000);
  assert.equal(snapshot.holdings[0].symbol, "AMZN");
  assert.equal(snapshot.holdings[0].lastPrice, 210);
  assert.equal(snapshot.holdings[0].stopLoss, 190);
  assert.equal(snapshot.options[0].optionType, "call");
  assert.equal(snapshot.options[0].strike, 250);
  assert.equal(snapshot.options[0].expiry, "2027-01-15");
  assert.equal(snapshot.options[0].stopLoss, 2.5);
  assert.equal(snapshot.shorts[0].symbol, "XYZ");
  assert.equal(snapshot.shorts[0].quantity, 5);
  assert.equal(snapshot.shorts[0].lastPrice, 48);
  assert.equal(snapshot.shorts[0].stopLoss, 55);
});

test("buildSnapshot falls back to the snapshot option price when option lastPrice is missing", () => {
  const snapshot = buildSnapshot({
    portfolioId: "1",
    summary: { accountValue: 1000, cash: 500 },
    stockTrades: [
      {
        symbol: "AAPL",
        quantity: 1,
        purchasePrice: 100,
        stock: { symbol: "AAPL", description: "Apple Inc.", technical: { lastPrice: 110 } },
      },
    ],
    optionTrades: [
      {
        option: {
          symbol: "AAPL270115C00200000",
          isPut: false,
          expirationDate: "2027-01-15",
          strikePrice: 200,
          stock: { symbol: "AAPL", description: "Apple Inc." },
        },
        quantity: 2,
        purchasePrice: 5,
        marketValue: 1200,
      },
    ],
  });
  assert.equal(snapshot.options[0].lastPrice, 6);
  assert.equal(snapshot.options[0].stopLoss, null);
});

test("mergeStopLossSources lets PORTFOLIO_JSON stop-loss edits win over the cached snapshot", () => {
  const cache = {
    cash: 1000,
    holdings: [{ symbol: "AMZN", quantity: 10, purchasePrice: 200, lastPrice: 210, stopLoss: 190 }],
    options: [
      { symbol: "AMZN", optionType: "call", strike: 250, expiry: "2027-01-15", quantity: 1, purchasePrice: 5, lastPrice: 6, stopLoss: 2.5 },
    ],
    shorts: [{ symbol: "XYZ", quantity: 5, purchasePrice: 50, lastPrice: 48, stopLoss: 55 }],
  };
  const secret = {
    cash: 1000,
    holdings: [{ symbol: "AMZN", quantity: 1, purchasePrice: 1, lastPrice: 1, stopLoss: 175 }],
    options: [
      { symbol: "AMZN", optionType: "call", strike: 250, expiry: "2027-01-15", quantity: 1, purchasePrice: 1, lastPrice: 1, stopLoss: 1.5 },
    ],
    shorts: [{ symbol: "XYZ", quantity: 1, purchasePrice: 1, lastPrice: 1, stopLoss: 60 }],
  };

  const merged = mergeStopLossSources(cache, secret);
  assert.equal(merged.holdings[0].stopLoss, 175);
  assert.equal(merged.holdings[0].quantity, 10);
  assert.equal(merged.options[0].stopLoss, 1.5);
  assert.equal(merged.options[0].strike, 250);
  assert.equal(merged.shorts[0].stopLoss, 60);
});

test("findVerificationCode picks the newest valid Investopedia email", () => {
  const now = Date.parse("2026-12-21T05:00:00Z");
  const messages = [
    { from: "other@example.com", receivedMs: now, subject: "12345 is your code", text: "" },
    {
      from: "Investopedia <no-reply@auth.investopedia.com>",
      receivedMs: now - 300000,
      subject: "11111 is your Investopedia verification code",
      text: "",
    },
    {
      from: "Investopedia <no-reply@auth.investopedia.com>",
      receivedMs: now - 1000,
      subject: "96910 is your Investopedia verification code",
      text: "",
    },
  ];
  assert.equal(findVerificationCode(messages, now), "96910");
});

test("findVerificationCode ignores old or unrelated messages", () => {
  const now = Date.parse("2026-12-21T05:00:00Z");
  const messages = [
    {
      from: "Investopedia <no-reply@auth.investopedia.com>",
      receivedMs: now - 200000,
      subject: "11111 is your code",
      text: "",
    },
    { from: "no-reply@auth.investopedia.com", receivedMs: now, subject: "Portfolio update", text: "No code here" },
  ];
  assert.equal(findVerificationCode(messages, now), null);
});

test("shouldSkipRetry skips fresh snapshots only for retry schedules", () => {
  assert.equal(shouldSkipRetry("0 11 * * *", 200), true);
  assert.equal(shouldSkipRetry("0 11 * * *", 210), false);
  assert.equal(shouldSkipRetry("0 12 * * *", 260), true);
  assert.equal(shouldSkipRetry("0 12 * * *", 270), false);
  assert.equal(shouldSkipRetry("0 8 * * *", 10), false);
  assert.equal(shouldSkipRetry("", 10), false);
  assert.equal(shouldSkipRetry("0 11 * * *", -1), false);
});

test("describeRefreshError and nextRefreshTry give useful failure text", () => {
  const blocked = describeRefreshError("Investopedia request failed: GraphQL HTTP 403: No Portfolio Information");
  assert.match(blocked.what, /blocked/i);
  assert.match(blocked.next, /self-hosted/i);

  const email = describeRefreshError("Timed out waiting for the Investopedia verification email.");
  assert.match(email.what, /verification email/i);
  assert.match(email.next, /Gmail/i);

  assert.equal(nextRefreshTry("schedule", "0 8 * * *"), "Next try: 11:00 UTC today.");
  assert.equal(nextRefreshTry("schedule", "0 11 * * *"), "Next try: 12:00 UTC today.");
  assert.match(nextRefreshTry("workflow_dispatch", ""), /manual run/i);
});
