# Daily Portfolio Agent

An automated agent that runs on GitHub Actions. It checks your stock, option and short positions in the Investopedia Stock Simulator portfolio, reads market news and earnings dates, and emails a report with a review of each position and suggested actions.

## What it does

1. Reads your holdings, cash, options, shorts and stop-loss levels from a private snapshot.
2. Gets live prices, 50-day and 200-day averages, 52-week range and momentum for your holdings from Yahoo Finance. It calculates the account value online as live stock value plus option value minus short liability plus cash. It does not use a saved account value.
3. Gets upcoming earnings dates from Yahoo Finance. Dates can be estimates.
4. Reads market news from CNBC and Yahoo Finance RSS feeds and links headlines to your holdings. The keyword rules are narrow to avoid false matches.
5. Evaluates stocks, options and short positions. It scores size, gain or loss, trend, option expiry and short risk.
6. Flags alerts: big daily moves, stop-loss hits, near stop-loss levels, earnings within 7 days, and option expiry within 7 days.
7. Saves one account value per day in a private Actions cache and shows a short history trend in the report.
8. Suggests broad index funds and ETFs to spread risk.
9. Saves an HTML report in `reports/` and emails it to you.

## Two daily reports

The daily report workflow runs twice a day:

- **13:00 UTC** - morning in New York, before the US market opens.
- **21:30 UTC** - after the US market closes. The subject and heading say "After close".

GitHub Actions can start a scheduled run a few minutes late. You can also run it by hand from the Actions tab.

## Fast alerts during market hours

A second workflow runs every 30 minutes on weekdays around US market hours. It checks only during the US market session (9:30 AM to 4:00 PM New York time).

It sends an email only when a stock or short position has a new alert for that day:

- A stop-loss hit.
- A price within 5% of a stop-loss level.
- A daily move of more than 5%.

It does not send duplicate emails for the same symbol and alert kind on the same day. Alert state is kept in a private Actions cache. If no rule triggers, no email is sent.

## Files

- `agent.mjs` - the entry script. Reads data, sends email and builds the report.
- `lib.mjs` - shared rules and helpers (no network calls). Tests use this file.
- `test/lib.test.mjs` - offline tests for alerts, options, shorts, news matching and history.
- `portfolio.example.json` - the snapshot shape. It contains no real holdings.
- `.github/workflows/daily-report.yml` - runs the report twice a day.
- `.github/workflows/fast-alerts.yml` - runs the 30-minute alert check on weekdays.

## Setup

### 1. Email key

1. Create a free account at https://resend.com with your Gmail address.
2. In Resend, create an API key.
3. In this GitHub repo, open Settings -> Secrets and variables -> Actions, and add:
   - `RESEND_API_KEY` - required.
   - `REPORT_EMAIL` - optional, defaults to `girishshenoy232@gmail.com`.
   - `MAIL_FROM` - optional, defaults to `Portfolio Agent <onboarding@resend.dev>`.

### 2. Private holdings snapshot

The repo stays public, but your holdings are not stored in it. Add the whole snapshot as a repository secret:

1. Copy the content of your local `portfolio.json`.
2. In GitHub, open Settings -> Secrets and variables -> Actions -> New repository secret.
3. Name it `PORTFOLIO_JSON` and paste the full JSON.

Both workflows read `PORTFOLIO_JSON` first. If it is missing, the run stops with a clear error. The daily run will not send a report until this secret is added.

To work on your computer, copy `portfolio.example.json` to `portfolio.json` and fill in your data. `portfolio.json` is in `.gitignore` and is not committed.

Old commits still contain the earlier public snapshot. Removing that old copy needs a separate history rewrite or a new repository. Do not do that unless you understand the impact.

### 3. Test

Run the daily report by hand: Actions tab -> "Daily portfolio report" -> Run workflow.

Run the alert check by hand: Actions tab -> "Fast portfolio alerts" -> Run workflow -> tick "force" to run outside market hours.

## Run by hand

    DRY_RUN=1 node agent.mjs                         # report only, no email
    node agent.mjs                                   # report and email (needs RESEND_API_KEY)
    DRY_RUN=1 ALERT_ONLY=1 FORCE_ALERT=1 node agent.mjs  # check alerts only
    node --test                                      # offline tests

For a local run, `portfolio.json` must exist. You can also set `PORTFOLIO_JSON` as an environment variable.

## Snapshot format

Your holdings are in `holdings`. Each stock needs a symbol, share count, buy price and optionally a stop-loss. `lastPrice` is only a display fallback and is never used for the account value.

Options are optional. The example below shows the fields the agent understands. `optionType` is `call` or `put`. `quantity` is the number of contracts. `multiplier` defaults to 100. `optionSymbol` is optional. If a live option quote is not available, the agent uses `lastPrice` as the option price and says so in the report.

```json
{
  "fetchedAt": "2026-12-19T04:12:07Z",
  "cash": 1000.0,
  "holdings": [
    {
      "symbol": "AAPL",
      "name": "Apple Inc.",
      "type": "Stock",
      "quantity": 10,
      "purchasePrice": 180.0,
      "lastPrice": 190.0,
      "stopLoss": 171.0
    }
  ],
  "options": [
    {
      "symbol": "AAPL",
      "underlyingSymbol": "AAPL",
      "optionSymbol": "AAPL260320C00250000",
      "optionType": "call",
      "strike": 250,
      "expiry": "2026-03-20",
      "quantity": 1,
      "purchasePrice": 6.5,
      "lastPrice": 7.2,
      "multiplier": 100,
      "stopLoss": 3.25
    }
  ],
  "shorts": [
    {
      "symbol": "XYZ",
      "name": "Example Co.",
      "quantity": 20,
      "purchasePrice": 50.0,
      "lastPrice": 46.0,
      "stopLoss": 55.0
    }
  ]
}
```

For shorts, `quantity` is a positive number of shares. `purchasePrice` is the price at which you sold short. The short stop-loss is above the current price: an alert fires when the price rises to or above it.

## Price checks

- Yahoo quotes are retried 3 times.
- The report stops and sends no email if a live quote fails for a held stock or short position. It does not use an old price for the account value.
- If an earnings date fetch fails, the report still sends and notes that the date is missing.
- Option values use a live option quote when one is available. Otherwise they use the snapshot option price and show a note.

## Alerts

The daily report alert section flags:

- A stock or short moved more than 5% in the latest session.
- A price is at or below a stop-loss level (or at or above it for a short).
- A price is within 5% of the stop-loss level.
- A stock has an earnings date within 7 days.
- An option expires within 7 days.

The fast alert email covers the first three rules only, so it can warn you during market hours.

## Snapshot age warning

The report warns when the holdings snapshot is old. Account value stays live because it uses online prices. The warning is about share counts, cash, buy prices, option details and short details, which come from the snapshot. The warning shows at the top of the report, in the email subject (`[Snapshot old]`), and in the log. The fast alert email also shows it.

The default limit is 24 hours. Change it with `SNAPSHOT_MAX_AGE_HOURS` in the workflow environment or when you run by hand.

When you trade in the simulator, refresh the snapshot and update the `PORTFOLIO_JSON` secret.

## Account history

The daily report saves one account value per date in a private GitHub Actions cache, not in the public repo. The report shows:

- Change since the first saved day.
- Change since the last saved day.
- The peak value and how far the current value is below it.
- A table of the last 10 saved days.

If GitHub removes the cache, history starts again from the next run.

## Limits

- The Investopedia portfolio page needs a sign-in. The agent cannot sign in for you. It uses your snapshot for tickers, share counts, cash, buy prices, option details, short details and stop-loss levels.
- Earnings dates can be estimates or missing for new listings.
- Option pricing can be from the snapshot when no live option quote is found.
- News matching is rule-based. It flags what may matter, not a prediction.
- The report is educational. It is not financial advice.
