# Daily Portfolio Agent

An automated agent that runs on GitHub Actions. It checks your stock, option and short positions in the Investopedia Stock Simulator portfolio, reads market news and earnings dates, and emails a report with a review of each position and suggested actions.

## What it does

1. Reads your holdings, cash, options, shorts and stop-loss levels from a private snapshot. A daily workflow refreshes the snapshot from the Investopedia Stock Simulator automatically.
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

## Automatic snapshot refresh

A third workflow runs at **08:00 UTC** every day, before the morning report. If that run fails, it runs again at **11:00 UTC** with the same steps. The 11:00 UTC retry is skipped when the cache already has a snapshot from the last 3.5 hours, so a successful morning run does not run twice. You can also run it by hand from the Actions tab.

It signs in to the Investopedia Stock Simulator with a one-time code sent to your Gmail address, reads the live portfolio through the simulator API, and writes the private snapshot to a GitHub Actions cache (`.state/portfolio.json`).

The daily report and fast alert workflows restore that cache and use it first. The `PORTFOLIO_JSON` secret is the fallback seed. Stop-loss levels are carried forward by matching each symbol (or option contract).

To change a stop-loss level, update the value in the `PORTFOLIO_JSON` secret. The next refresh copies the new level into the cached snapshot.

If the refresh fails, the last cached snapshot is kept, the workflow sends you an alert email with the subject "Portfolio snapshot refresh failed", and a retry is scheduled for 11:00 UTC. The email shows the age of the old snapshot and a link to the failed run log. It uses the same `RESEND_API_KEY`, `MAIL_FROM` and `REPORT_EMAIL` settings as the reports. If `RESEND_API_KEY` is missing, no alert email is sent.

## Optional self-hosted refresh runner

The default refresh workflow runs on GitHub-hosted Ubuntu runners. Investopedia can block requests from those runners. If the refresh shows `HTTP 403` or `No Portfolio Information`, you can run it on a machine with a normal home or office IP instead.

To use the fallback, change `runs-on` in `.github/workflows/refresh-snapshot.yml` to `[self-hosted, linux, portfolio-refresh]`, commit the change, and run the workflow by hand or wait for the schedule.

1. Pick a machine that stays on at 08:00 UTC and 11:00 UTC. A laptop is fine if it does not sleep.
2. Open this repo on GitHub: Settings -> Actions -> Runners -> New self-hosted runner.
3. Follow the commands GitHub shows for Linux. Add the labels `linux` and `portfolio-refresh` when you register the runner.
4. Install Node.js 22 and Chromium on that machine:
   - `npm ci`
   - `npx playwright install chromium`
   - On Linux, install the Chromium system libraries too if Playwright asks for them.
5. Keep the runner process running. GitHub shows the start command; on Linux it is `./run.sh`.
6. Run "Refresh portfolio snapshot" by hand from the Actions tab. The log should end with `Snapshot refreshed`.
7. Leave the runner on. The 08:00 UTC and 11:00 UTC schedules then use it.

The same repository secrets are used. Nothing else changes. If the machine is off at schedule time, that run is skipped and the last cached snapshot stays in use.

## Files

- `agent.mjs` - the entry script. Reads data, sends email and builds the report.
- `refresh.mjs` - signs in to Investopedia, reads the portfolio and updates the private snapshot.
- `refresh-lib.mjs` - pure helpers for the snapshot refresh (no network calls).
- `notify-refresh-failure.mjs` - sends the alert email when the snapshot refresh fails.
- `lib.mjs` - shared rules and helpers (no network calls). Tests use this file.
- `test/lib.test.mjs` - offline tests for alerts, options, shorts, news matching and history.
- `test/refresh.test.mjs` - offline tests for verification code parsing and snapshot building.
- `portfolio.example.json` - the snapshot shape. It contains no real holdings.
- `.github/workflows/daily-report.yml` - runs the report twice a day.
- `.github/workflows/fast-alerts.yml` - runs the 30-minute alert check on weekdays.
- `.github/workflows/refresh-snapshot.yml` - refreshes the private holdings snapshot daily.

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

The report and alert workflows read the refreshed snapshot cache first. If the cache is missing, they use `PORTFOLIO_JSON`. If both are missing, the run stops with a clear error. Keep `PORTFOLIO_JSON` saved as a fallback and as the place to edit stop-loss levels.

To work on your computer, copy `portfolio.example.json` to `portfolio.json` and fill in your data. `portfolio.json` is in `.gitignore` and is not committed.

This repository history has no public holdings snapshot. Keep `portfolio.json` private and never commit it.

### 3. Gmail app password for snapshot refresh

The refresh workflow reads the Investopedia sign-in code from Gmail over IMAP. It needs a Google app password, not your normal Google password.

1. Turn on 2-Step Verification for the Google account that receives the Investopedia codes: https://myaccount.google.com/security
2. Open https://myaccount.google.com/apppasswords and create an app password named "GitHub portfolio refresh".
3. Copy the 16-character app password.
4. In GitHub, open Settings -> Secrets and variables -> Actions -> New repository secret and add:
   - `GMAIL_APP_PASSWORD` - required. Paste the 16-character Google app password (spaces are ignored).
   - `GMAIL_ADDRESS` - optional, defaults to `girishshenoy232@gmail.com`.
   - `INVEST_EMAIL` - optional, only if the Investopedia login email is different from `GMAIL_ADDRESS`.
   - `PORTFOLIO_ID` - optional, only if you want to force a specific portfolio ID.

### 4. Test

Run the snapshot refresh by hand first: Actions tab -> "Refresh portfolio snapshot" -> Run workflow. Check that the log ends with `Snapshot refreshed` and shows position counts only.

Run the daily report by hand: Actions tab -> "Daily portfolio report" -> Run workflow.

Run the alert check by hand: Actions tab -> "Fast portfolio alerts" -> Run workflow -> tick "force" to run outside market hours.

## Run by hand

    DRY_RUN=1 node agent.mjs                         # report only, no email
    node agent.mjs                                   # report and email (needs RESEND_API_KEY)
    DRY_RUN=1 ALERT_ONLY=1 FORCE_ALERT=1 node agent.mjs  # check alerts only
    node --test                                      # offline tests

For a local refresh run: `npm ci`, `npx playwright install chromium`, then set `GMAIL_APP_PASSWORD` and run `node refresh.mjs`.

For a local report run, `portfolio.json` must exist. You can also set `PORTFOLIO_JSON` as an environment variable.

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

The snapshot refresh workflow updates the cached snapshot every day at 08:00 UTC. When you trade in the simulator, run "Refresh portfolio snapshot" by hand if you do not want to wait for the next scheduled run.

## Account history

The daily report saves one account value per date in a private GitHub Actions cache, not in the public repo. The report shows:

- Change since the first saved day.
- Change since the last saved day.
- The peak value and how far the current value is below it.
- A table of the last 10 saved days.

If GitHub removes the cache, history starts again from the next run.

## Limits

- The snapshot refresh needs a valid Gmail app password and an Investopedia code email. If refresh fails, the last cached snapshot is kept, the workflow sends an alert email, and the report warns that the snapshot is old.
- The refresh workflow uses automated browser sign-in. If Investopedia changes its login page or blocks the automated browser, the refresh fails and the cached snapshot stays in place until it is fixed.
- Earnings dates can be estimates or missing for new listings.
- Option pricing can be from the snapshot when no live option quote is found.
- News matching is rule-based. It flags what may matter, not a prediction.
- The report is educational. It is not financial advice.
