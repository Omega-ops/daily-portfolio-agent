// Email alert when the snapshot refresh workflow fails.
// The daily report and fast alerts keep using the last saved snapshot in that case.
// Uses the same Resend settings as agent.mjs.

import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describeRefreshError, nextRefreshTry } from "./refresh-lib.mjs";

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const SNAPSHOT_FILE = path.join(ROOT, ".state", "portfolio.json");
const ERROR_FILE = path.join(ROOT, ".state", "refresh-error.txt");

const REPORT_EMAIL = process.env.REPORT_EMAIL || "girishshenoy232@gmail.com";
const MAIL_FROM = process.env.MAIL_FROM || "Portfolio Agent <onboarding@resend.dev>";
const RUN_URL = process.env.RUN_URL || "";
const RUN_EVENT = process.env.RUN_EVENT || "";
const RUN_SCHEDULE = process.env.RUN_SCHEDULE || "";
const DRY_RUN = Boolean(process.env.DRY_RUN);

function esc(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function ageText(iso) {
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return "";
  const hours = Math.max(0, (Date.now() - t) / 3600000);
  if (hours < 1) return `${Math.round(hours * 60)} minute(s) ago`;
  if (hours < 48) return `${Math.round(hours)} hour(s) ago`;
  return `${Math.round(hours / 24)} day(s) ago`;
}

async function snapshotLine() {
  try {
    const raw = await readFile(SNAPSHOT_FILE, "utf8");
    const data = JSON.parse(raw);
    if (data?.fetchedAt) {
      const age = ageText(data.fetchedAt);
      return `The last saved snapshot is from ${data.fetchedAt}${age ? ` (${age})` : ""}.`;
    }
  } catch {
    // Missing or invalid snapshot: the report will stop on its own.
  }
  return "No saved snapshot was found in the cache. The reports use the PORTFOLIO_JSON secret instead, if it is set.";
}

async function errorLine() {
  try {
    const raw = await readFile(ERROR_FILE, "utf8");
    return raw.trim().slice(0, 1000);
  } catch {
    return "";
  }
}

async function main() {
  const snapshot = await snapshotLine();
  const errorText = await errorLine();
  const info = describeRefreshError(errorText);
  const subject = "Portfolio snapshot refresh failed";
  const html = `<div style="font-family:Arial,sans-serif;line-height:1.5;">
<h2>Portfolio snapshot refresh failed</h2>
<p>The automatic Investopedia snapshot refresh did not finish.</p>
<p><b>What failed:</b> ${esc(info.what)}</p>
<p><b>Next step:</b> ${esc(info.next)}</p>
${errorText ? `<p><b>Error:</b> ${esc(errorText)}</p>` : ""}
<p>${esc(snapshot)}</p>
<p>Daily reports and fast alerts will keep using that saved snapshot. Account value is still live, but share counts, cash, buy prices and option details can be old. They also show a snapshot age warning.</p>
${RUN_URL ? `<p>See the failed run log: <a href="${esc(RUN_URL)}">${esc(RUN_URL)}</a></p>` : ""}
<p>${esc(nextRefreshTry(RUN_EVENT, RUN_SCHEDULE))} You can also run "Refresh portfolio snapshot" by hand from the Actions tab.</p>
<p>This is an automated message. Not financial advice.</p>
</div>`;

  if (DRY_RUN) {
    console.log(`Would email ${REPORT_EMAIL}: ${subject}`);
    console.log(`What failed: ${info.what}`);
    console.log(`Next step: ${info.next}`);
    if (errorText) console.log(`Error: ${errorText}`);
    console.log(snapshot);
    console.log(nextRefreshTry(RUN_EVENT, RUN_SCHEDULE));
    return;
  }

  const key = process.env.RESEND_API_KEY;
  if (!key) {
    throw new Error("RESEND_API_KEY is not set. Cannot send the snapshot failure alert.");
  }

  const res = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
    body: JSON.stringify({ from: MAIL_FROM, to: [REPORT_EMAIL], subject, html }),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`Resend HTTP ${res.status}: ${text.slice(0, 300)}`);
  console.log("Snapshot failure alert email sent.");
}

try {
  await main();
} catch (err) {
  console.error(`ERROR: ${err?.message || err}`);
  process.exitCode = 1;
}
