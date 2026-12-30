#!/usr/bin/env node
/**
 * HireHop → Supabase Jobs Sync
 * -----------------------------
 * 1. Authenticates to HireHop with the API token only (see HireHop auth below)
 * 2. Fetches the Job Income report (1st of previous month → 2040-01-01)
 * 3. Transforms data exactly as the HTML upload function does
 * 4. Upserts into Supabase Jobs table (insert new, update changed, skip unchanged)
 *
 * Supabase traffic is batched: Jobs and JobCostings are each read ONCE per run,
 * compared in memory, and only new/changed rows are written back in a single
 * upsert per table. An idle run is 2 reads + the SyncRuns record, instead of
 * 2-3 requests per job (which was ~100k logged API requests a day).
 *
 * Usage:    node hirehop_export.js
 * Schedule: Windows Task Scheduler → node C:\path\to\hirehop_export.js
 */

const fs = require("fs");
const path = require("path");

// ── Config ─────────────────────────────────────────────────────────────────
const HIREHOP_BASE   = "https://myhirehop.com";
const HIREHOP_CO     = "DEFTR";
const HIREHOP_EMAIL  = process.env.HIREHOP_EMAIL || "lorraine@dlcevents.com";
const HIREHOP_PASS   = process.env.HIREHOP_PASS;
const HIREHOP_TOKEN  = (process.env.HIREHOP_TOKEN || "").trim();
const HIREHOP_DEPOT  = [2];
const HIREHOP_STATUS = ["0","0.5","1","2","2.5","3","4","5","5.5","6","7","8","9",
                        "10","10.1","10.2","10.3","10.4","10.5","10.6","11"];

const SB_URL = process.env.SB_URL || "https://otvxgiujssoyzrfkdlzb.supabase.co";
const SB_KEY = process.env.SB_KEY;
const J_TABLE = "Jobs";
const JC_TABLE = "JobCostings";

// Columns the HTML allows into Supabase (matches J_UPLOAD_ALLOWED_COLUMNS)
const ALLOWED_COLUMNS = new Set([
  "Job","Job name","Depot","Company","Created on","Outgoing","Returning",
  "Total","Net invoiced","Tax","Invoiced","Credits","Uninvoiced","Costs",
  "Unapproved Costs","Profit","Margin","Paid","Job type","Status","Manager",
  "INVOICE STATUS","Reference","Client reference","Deliver to",
  "Delivery address","Email","Project name","Contact name","Mobile",
  "Telephone","Goods out","Goods in","TDRA License"
]);

// ── TDRA License (HireHop job custom field) ────────────────────────────────
// Custom fields come through the report flattened as "~<field id>" keys (see
// "~JobCosts" below). The TDRA License field's id is found by name — the first
// "~…" key containing "tdra" — so it keeps working whatever HireHop calls it
// internally. Override with HIREHOP_TDRA_FIELD (e.g. "~TDRALicense") if needed.
const TDRA_FIELD_ENV = (process.env.HIREHOP_TDRA_FIELD || "").trim();
let tdraKey = null;
function findTdraKey(rows) {
  if (TDRA_FIELD_ENV) return TDRA_FIELD_ENV;
  for (const r of rows) {
    const k = Object.keys(r || {}).find(k => k.startsWith("~") && /tdra/i.test(k));
    if (k) return k;
  }
  return null;
}
// "LM26-00996-01" — trimmed, upper-cased; blank → null
function tdraValue(row) {
  if (!tdraKey) return null;
  const s = String(row[tdraKey] ?? "").trim();
  return s ? s.toUpperCase() : null;
}

// HireHop API numeric status → text label
// NOTE: The HireHop API returns different numeric codes to the web UI.
// This map was corrected by cross-referencing the API export against a manual
// export — the original map was shifted by one step throughout.
// ⚠ Codes for Invoiced, Part Paid, Paid, and Lost - No reply are not confirmed
//   from data (none appeared in the reference dataset). Verify against a live
//   job in each of those states and update accordingly.
const STATUS_MAP = {
  "0":    "Enquiry",
  "0.5":  "Followed Up",
  "1":    "Provisional",
  "2":    "Confirmed",
  "3":    "Prepped",
  "4":    "Prepped",            // DLC treats code 4 as Prepped
  "5":    "Dispatched",
  "6":    "Returned Incomplete",
  "7":    "Returned",
  "9":    "Cancelled",
  "10":   "Lost - Budget",
  "10.1": "Lost - Client lost pitch",
  "10.2": "Lost - Event cancelled",
  "10.3": "Lost - Other",
  "10.4": "Lost - Other",
  "10.5": "Lost - Other",
  "10.6": "Lost - Other",
  "11":   "Missing Equipment",
  // Unconfirmed — verify against live jobs in these states:
  // "4.5": "Part Paid",       // ?
  // "6":   "Paid",            // ? (conflicts with Returned Incomplete above if same code)
  // "8":   "Lost - No reply", // ?
};

// Date columns that get converted to ISO YYYY-MM-DD (matches jCellToValue)
const DATE_COLS = new Set(["created on","created","outgoing","returning","goods out","goods in"]);

// ── Date range ─────────────────────────────────────────────────────────────
function getDateRange() {
  const now  = new Date();
  const from = new Date(now.getFullYear(), now.getMonth() - 1, 1);
  const pad  = n => String(n).padStart(2, "0");
  const fmt  = d => `${d.getFullYear()}-${pad(d.getMonth()+1)}-${pad(d.getDate())}`;
  return { from: fmt(from), upto: "2040-01-01" };
}

// ── Cookie helpers ─────────────────────────────────────────────────────────
function parseCookies(jar, headerVal) {
  const pair = headerVal.split(";")[0].trim();
  const idx  = pair.indexOf("=");
  if (idx < 0) return jar;
  jar[pair.slice(0, idx).trim()] = pair.slice(idx + 1).trim();
  return jar;
}
function cookieStr(jar) {
  return Object.entries(jar).map(([k,v]) => `${k}=${v}`).join("; ");
}

// ── HireHop login ──────────────────────────────────────────────────────────
async function login() {
  console.log("Logging in to HireHop...");
  let jar = {};

  const r1 = await fetch(`${HIREHOP_BASE}/login.php`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", "origin": HIREHOP_BASE },
    body: `loc=home.php&code=${encodeURIComponent(HIREHOP_CO)}&type=login&rem=1`,
    redirect: "manual",
  });
  r1.headers.forEach((v,k) => { if(k.toLowerCase()==="set-cookie") parseCookies(jar,v); });
  console.log(`  Step 1 status: ${r1.status}, cookies: ${JSON.stringify(Object.keys(jar))}`);
  console.log(`  Logging in as: ${HIREHOP_EMAIL}, pass set: ${!!HIREHOP_PASS}`);

  const r2 = await fetch(`${HIREHOP_BASE}/login_msg.php`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", "origin": HIREHOP_BASE, "cookie": cookieStr(jar) },
    body: `loc=&code=${encodeURIComponent(HIREHOP_CO)}&rem=1&username=${encodeURIComponent(HIREHOP_EMAIL)}&password=${encodeURIComponent(HIREHOP_PASS)}`,
    redirect: "manual",
  });
  r2.headers.forEach((v,k) => { if(k.toLowerCase()==="set-cookie") parseCookies(jar,v); });
  console.log(`  Step 2 status: ${r2.status}, cookies: ${JSON.stringify(Object.keys(jar))}`);
  const r2body = await r2.text().catch(()=>'');
  console.log(`  Step 2 body: ${r2body.slice(0,300)}`);

  if (!jar["id"] || !jar["password"]) throw new Error("Login failed — missing session cookies");
  console.log(`  ✅ Logged in (user ${jar["id"]})`);
  return jar;
}

// ── HireHop auth ───────────────────────────────────────────────────────────
// The syncs use ONLY the API token (HIREHOP_TOKEN), sent as token= on every
// request. They never log in with the password, because a HireHop login as the
// token's user cancels that token. That breaks the Portal's "Change Status" and
// contact-push buttons, and every later run then "falls back" and logs in again,
// so the token can never recover (the loop that ran from 13 Dec 2026).
//   • A HireHop error page / outage (5xx, or HTML instead of JSON) is retried —
//     it is NOT a token refusal. Treating it as one is what started that loop.
//   • A genuine refusal fails the run loudly (SyncErrors + SyncRuns) so the
//     token gets replaced, instead of silently logging in.
//   • Password login is used only when no token is set at all, or when
//     HIREHOP_ALLOW_PASSWORD_FALLBACK=1 is set deliberately. In login mode a
//     "logged out" reply (another session took over) triggers a fresh login.
const ALLOW_PW_FALLBACK = process.env.HIREHOP_ALLOW_PASSWORD_FALLBACK === "1";
const hhAuth = { mode: HIREHOP_TOKEN ? "token" : "login", jar: null, fellBack: false, relogins: 0 };
const HH_AUTH_ERR = /logged out|log ?in|token|\[1175\]/i;
const hhSleep = ms => new Promise(r => setTimeout(r, ms));
const HH_TOKEN_REFUSED =
  "HireHop refused the API token (HIREHOP_TOKEN). Generate a new API token in HireHop for the sync user " +
  "and update HIREHOP_TOKEN in both the GitHub repo secrets (mdbreakspear/dlcevents) and the Supabase " +
  "Edge Function secrets. The sync does not log in with the password, as that cancels the token.";

async function hhGet(url, referer) {
  for (let attempt = 1; ; attempt++) {
    if (hhAuth.mode === "login" && !hhAuth.jar) hhAuth.jar = await login();
    const full = hhAuth.mode === "token"
      ? url + (url.includes("?") ? "&" : "?") + "token=" + encodeURIComponent(HIREHOP_TOKEN)
      : url;
    const headers = { "accept": "application/json", "x-requested-with": "XMLHttpRequest", "referer": referer };
    if (hhAuth.mode === "login") headers["cookie"] = cookieStr(hhAuth.jar);

    let res, text;
    try {
      res  = await fetch(full, { headers });
      text = await res.text();
    } catch (e) {
      if (attempt < 3) { console.warn(`  ⚠ HireHop network error (${e.message}) — retrying`); await hhSleep(5000 * attempt); continue; }
      throw e;
    }

    // HireHop outage / error page → retry; never a reason to log in
    const isHtml = text.trim().startsWith("<");
    if ((res.status >= 500 || isHtml) && attempt < 3) {
      console.warn(`  ⚠ HireHop returned ${res.status >= 500 ? "HTTP " + res.status : "a web page"} — retrying`);
      await hhSleep(5000 * attempt);
      continue;
    }

    let authErr = res.status === 401 || res.status === 403;
    if (!authErr) {
      try { const d = JSON.parse(text); authErr = !!(d && d.error && HH_AUTH_ERR.test(String(d.error))); } catch (_) {}
    }
    if (hhAuth.mode === "token" && (authErr || isHtml)) {
      if (ALLOW_PW_FALLBACK && HIREHOP_PASS) {
        console.warn("  ⚠ HireHop refused the API token — HIREHOP_ALLOW_PASSWORD_FALLBACK=1, logging in with the password");
        hhAuth.mode = "login"; hhAuth.fellBack = true;
        continue;
      }
      throw new Error(isHtml && !authErr
        ? "HireHop kept returning a web page instead of data (token refused or HireHop down). " + HH_TOKEN_REFUSED
        : HH_TOKEN_REFUSED);
    }
    if (hhAuth.mode === "login" && authErr && hhAuth.relogins < 2) {
      console.warn("  ⚠ HireHop session was logged out — logging in again");
      hhAuth.relogins++; hhAuth.jar = null;
      continue;
    }
    return { res, text };
  }
}
const hhAuthNote = () => hhAuth.fellBack ? " · HireHop API token refused, used password login" : "";

// ── Fetch HireHop report ───────────────────────────────────────────────────
async function fetchReport(from, upto) {
  const url = `${HIREHOP_BASE}/reports/job_income_list.php`
    + `?from=${from}&upto=${upto}`
    + `&status=${encodeURIComponent(JSON.stringify(HIREHOP_STATUS))}`
    + `&depot=${encodeURIComponent(JSON.stringify(HIREHOP_DEPOT))}`;

  const { res, text } = await hhGet(url, `${HIREHOP_BASE}/reports/job_income.php`);
  if (res.status !== 200) throw new Error(`HTTP ${res.status}: ${text.slice(0,200)}`);

  const data = JSON.parse(text);
  if (data.error) throw new Error(`HireHop error: ${data.error}`);

  const rows = data.data || data.rows || (Array.isArray(data) ? data : null);
  if (!Array.isArray(rows)) throw new Error("Unexpected response shape from HireHop");
  console.log(`  ✅ Fetched ${rows.length} jobs from HireHop`);
  return rows;
}

// ── Transform a HireHop row → Supabase payload ─────────────────────────────
// Mirrors exactly what jBuildJobsPayload + jCellToValue does in the HTML
function transformRow(row) {
  // Map HireHop API fields → CSV column names (as the HTML sees them)
  const mapped = {
    "Job":              String(row.JOB_ID  ?? "").trim(),
    "Job name":         row.JOB_NAME   ?? null,
    "Depot":            row.DEPOT      ?? null,
    "Company":          row.COMPANY    ?? null,
    "Created on":       row.CREATE_DATE?? null,
    "Outgoing":         row.OUT_DATE   ?? null,
    "Returning":        row.RETURN_DATE?? null,
    "Total":            row.TOTAL      ?? null,
    "Net invoiced":     row.INVOICED   ?? null,
    "Tax":              row.VAT_AMOUNT ?? null,
    "Invoiced":         row.GROSS_INVOICED ?? null,
    "Credits":          row.CREDITS    ?? null,
    "Uninvoiced":       row.UNINVOICED ?? null,
    "Costs":            row.COSTS      ?? null,
    "Unapproved Costs": row.UNAPPROVED_COSTS ?? null,
    "Profit":           row.PROFIT     ?? null,
    "Margin":           row.MARGIN     ?? null,
    "Paid":             row.PAID       ?? null,
    "Job type":         row.JOB_TYPE   ?? null,
    "Status":           STATUS_MAP[String(row.STATUS)] ?? row.STATUS ?? null,
    "Manager":          row.MANAGER    ?? null,
    "Email":            row.EMAIL      ?? null,
    "Project name":     row.PROJECT_NAME ?? null,
    "Contact name":     row.NAME       ?? null,
    "Mobile":           row.MOBILE     ?? null,
    "Telephone":        row.TELEPHONE  ?? null,
    "Client reference": row.CLIENT_REF ?? null,
    "Delivery address": row.VENUE_ADDRESS ?? null,
    "Deliver to":       row.VENUE      ?? null,
    "TDRA License":     tdraValue(row),
  };

  const payload = {};

  for (const [col, raw] of Object.entries(mapped)) {
    if (!ALLOWED_COLUMNS.has(col)) continue;

    const s = String(raw ?? "").trim();
    if (!s) { payload[col] = null; continue; }

    // Date columns → ISO YYYY-MM-DD (mirrors jCellToValue)
    if (DATE_COLS.has(col.toLowerCase())) {
      // HireHop returns ISO datetime like "2024-06-27 09:45:19" — take date part only
      const isoMatch = s.match(/^(\d{4}-\d{2}-\d{2})/);
      if (isoMatch) { payload[col] = isoMatch[1]; continue; }
      // DD/MM/YYYY
      const dmySlash = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
      if (dmySlash) {
        const [,d,m,y] = dmySlash;
        payload[col] = `${y}-${m.padStart(2,"0")}-${d.padStart(2,"0")}`;
        continue;
      }
    }

    // Numeric: strip currency symbols/commas (mirrors jCellToValue)
    const cleaned = s.replace(/,/g,"");
    if (/^[-+]?\d+(\.\d+)?$/.test(cleaned)) { payload[col] = Number(cleaned); continue; }

    payload[col] = s;
  }

  return payload;
}

// ── Supabase helpers ───────────────────────────────────────────────────────
async function sbRequest(method, path, body, prefer) {
  const res = await fetch(`${SB_URL}/rest/v1${path}`, {
    method,
    headers: {
      "apikey":        SB_KEY,
      "Authorization": `Bearer ${SB_KEY}`,
      "Content-Type":  "application/json",
      "Prefer":        prefer || "return=representation",
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let data = null;
  try { data = JSON.parse(text); } catch(e) {}
  if (res.status >= 400) throw new Error(`Supabase ${method} ${path} → ${res.status}: ${text.slice(0,300)}`);
  return data;
}

// Read a whole table in pages (PostgREST caps a response at 1000 rows), ordered
// by the unique "Job" column so paging is stable.
const SB_PAGE = 1000;
async function sbFetchAll(table, select) {
  const out = [];
  for (let offset = 0; ; offset += SB_PAGE) {
    const page = await sbRequest("GET",
      `/${table}?select=${encodeURIComponent(select)}&order=Job.asc&limit=${SB_PAGE}&offset=${offset}`);
    if (!Array.isArray(page)) throw new Error(`Unexpected response reading ${table}`);
    out.push(...page);
    if (page.length < SB_PAGE) break;
  }
  return out;
}

// Insert-or-update many rows in ONE request, matched on the unique "Job" column.
// Only the columns present in the rows are written; every row in a batch must
// carry the same keys (PostgREST nulls out columns that some rows omit).
async function sbUpsert(table, rows) {
  if (!rows.length) return;
  await sbRequest("POST", `/${table}?on_conflict=Job`, rows,
    "resolution=merge-duplicates,return=minimal");
}

// Write a batch; if the batch is rejected, retry row by row so one bad row
// cannot block the rest. Returns the rows that still failed, with the error.
async function sbUpsertBatch(table, rows) {
  if (!rows.length) return [];
  try {
    await sbUpsert(table, rows);
    return [];
  } catch (batchErr) {
    console.warn(`  ⚠ ${table} batch upsert failed (${batchErr.message}) — retrying row by row`);
    const failed = [];
    for (const row of rows) {
      try { await sbUpsert(table, [row]); }
      catch (e) { failed.push({ row, error: e }); }
    }
    return failed;
  }
}

// ── JobCostings (HireHop "Known Job Costs" custom field) ───────────────────
// The report returns the custom field flattened as the tilde key "~JobCosts"
// (a formatted string, e.g. "1000.00"; empty string when unset). Parse it to a
// number; return null when blank / non-numeric.
function parseJobCosts(row) {
  const raw = row["~JobCosts"];
  if (raw === null || raw === undefined) return null;
  const s = String(raw).replace(/,/g, "").trim();
  if (s === "") return null;
  const n = parseFloat(s);
  return Number.isFinite(n) ? n : null;
}

// Fill rule (a): HireHop is a FALLBACK cost source, never authoritative.
// Write the HireHop JobCosts value only when the existing Job Cost is null OR 0
// (i.e. no real Xero cost is present). A non-zero existing cost — which would
// have come from a Xero Project Financials import — is left untouched.
// Profit = Total − JobCosts. Applies to all job types.
//
// `existing` is this job's row from the single JobCostings read (or undefined).
// Returns the row to upsert, or null when nothing needs writing — including
// when the stored Job Cost and Profit already match, so an unchanged job is no
// longer re-written on every run.
const sameMoney = (a, b) =>
  a !== null && a !== undefined && Number.isFinite(Number(a)) && Math.abs(Number(a) - b) < 0.005;

function planCosting(row, payload, existing, summary) {
  const jobId    = payload["Job"];
  const jobCosts = parseJobCosts(row);
  if (jobCosts === null) { summary.costSkipped++; return null; }   // HireHop has no value → do nothing

  // Total from the same report row (already mapped into the Jobs payload).
  const totalNum = parseFloat(String(payload["Total"] ?? "").replace(/,/g, "").trim());
  const total    = Number.isFinite(totalNum) ? totalNum : 0;
  const profit   = Number((total - jobCosts).toFixed(2));

  const existingCost = existing && existing["Job Cost"] !== null && existing["Job Cost"] !== undefined
    ? Number(existing["Job Cost"]) : null;

  // Only fill when existing cost is null or exactly 0.
  if (existingCost !== null && existingCost !== 0) { summary.costPreserved++; return null; }

  // Already holds exactly what we would write → nothing to do.
  if (existing && sameMoney(existing["Job Cost"], jobCosts) && sameMoney(existing["Profit"], profit)) {
    summary.costUnchanged++;
    return null;
  }

  return {
    Job:        jobId,
    "Job Cost": jobCosts,
    "Profit":   profit,
    updated_at: new Date().toISOString(),
    updated_by: "HireHop sync",
  };
}

// Write a row to SyncErrors so the CRM notifications panel can surface it.
// Silently swallows its own errors so error reporting never crashes the sync.
async function sbReportSyncError(errorDetail, context) {
  try {
    await sbRequest("POST", "/SyncErrors", {
      sync_name:    "HireHop → Supabase",
      error_detail: String(errorDetail ?? "Unknown error").slice(0, 500),
      context:      context ? String(context).slice(0, 200) : null,
      created_at:   new Date().toISOString(),
    });
  } catch(e) {
    console.warn("  ⚠ Could not write to SyncErrors table:", e.message);
  }
}

// Write a sync run record to SyncRuns so the CRM shows last-run status.
async function sbWriteSyncRun(status, detail) {
  try {
    await sbRequest("POST", "/SyncRuns", {
      sync_name:  "HireHop → Supabase (Jobs)",
      tab:        "jobs",
      status:     status,
      detail:     detail ? String(detail).slice(0, 500) : null,
      ran_at:     new Date().toISOString(),
    });
  } catch(e) {
    console.warn("  ⚠ Could not write to SyncRuns table:", e.message);
  }
}

// ── Missing items (Returned Incomplete jobs → MissingDamaged) ──────────────
// For every job HireHop reports as Returned Incomplete (status 6) we read the
// check-in list (the same call HireHop's "Check job in..." screen makes) and
// log each short line as a "Missing" row: item title + quantity not returned.
//   • TYPE 2 = hire stock, TYPE 3 = custom items → checked. TYPE 1 = sales /
//     consumables (tape etc.) → ignored, they're never expected back.
//   • Rows are keyed on (job_number, hh_list_id), so re-runs update, not dupe.
//   • Rows at an "open" status (Identified, Informed, Accepted, Dispute) are
//     tracked: quantity follows HireHop, and if the item later gets checked in
//     (or the job leaves Returned Incomplete with nothing short) the row is
//     closed as "Rectified". Paid / Rectified rows are never touched, since
//     money has changed hands or the line is already closed.
//   • Invoiced rows keep their status, but when the item is checked back in
//     they are flagged once: hh_returned_at is stamped and a comment added so
//     staff can check whether a credit is due (CRM shows the row green with a
//     "Returned" pill).
const MD_TABLE          = "MissingDamaged";
const MD_CHECK_TYPES    = new Set([2, 3]);
const RETURNED_INCOMPLETE = "6";
const MD_OPEN_STATUSES  = ["Identified", "Informed", "Accepted", "Dispute"];
const mdIsOpen = st => MD_OPEN_STATUSES.includes(st);
const MD_RETURNED_COMMENT = "Returned on HireHop: check whether a credit is due";

function uaeToday() {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Dubai" }).format(new Date());
}

// HireHop answers the check-in list with error 327 while a job is busy on its
// side (typically while the warehouse is checking it in). It clears by itself,
// so it is retried once and then skipped until the next run, not reported as
// an error. Nothing is changed for that job in the meantime.
const HH_BUSY_CODES = new Set(["327"]);
class HireHopBusy extends Error {}

async function fetchCheckInList(jobId) {
  const url = `${HIREHOP_BASE}/modules/scanning/get_check_in_list.php?main_id=${encodeURIComponent(jobId)}&kind=3`;
  for (let attempt = 1; ; attempt++) {
    const { res, text } = await hhGet(url, `${HIREHOP_BASE}/job.php?id=${jobId}`);
    if (res.status !== 200) throw new Error(`check-in list HTTP ${res.status}`);
    const data = JSON.parse(text);
    if (data.error) {
      if (HH_BUSY_CODES.has(String(data.error).trim())) {
        if (attempt < 2) { await hhSleep(4000); continue; }
        throw new HireHopBusy(`HireHop error: ${data.error}`);
      }
      throw new Error(`HireHop error: ${data.error}`);
    }
    if (!Array.isArray(data.rows)) throw new Error("Unexpected check-in list shape");
    return data.rows;
  }
}

function appendComment(existing, text) {
  const arr = Array.isArray(existing) ? existing : [];
  return [...arr, { ts: new Date().toISOString(), user: "HireHop sync", text }].slice(-5);
}

async function syncMissingItems(reportRows) {
  console.log(`\nSyncing missing items (${MD_TABLE})...`);
  const s = { jobs: 0, inserted: 0, updated: 0, closed: 0, returned: 0, failed: 0, busy: [] };

  // Jobs currently Returned Incomplete in HireHop → company lookup
  const riJobs = new Map();
  for (const row of reportRows) {
    if (String(row.STATUS) === RETURNED_INCOMPLETE && row.JOB_ID) {
      riJobs.set(String(row.JOB_ID).trim(), row.COMPANY ?? null);
    }
  }

  // Open auto-rows (so items on jobs that have since left Returned Incomplete get closed)
  const open = await sbRequest("GET",
    `/${MD_TABLE}?hh_list_id=not.is.null&status=in.(${MD_OPEN_STATUSES.join(",")})&select=id,job_number,hh_list_id,quantity,memo,Comments`);
  const openByJob = new Map();
  for (const r of open || []) {
    if (!openByJob.has(r.job_number)) openByJob.set(r.job_number, []);
    openByJob.get(r.job_number).push(r);
  }

  // Invoiced auto-rows not yet flagged as returned → keep watching their jobs
  const invoiced = await sbRequest("GET",
    `/${MD_TABLE}?hh_list_id=not.is.null&status=eq.Invoiced&hh_returned_at=is.null&select=job_number`);
  const invoicedJobs = (invoiced || []).map(r => r.job_number).filter(Boolean);

  const jobIds = new Set([...riJobs.keys(), ...openByJob.keys(), ...invoicedJobs]);
  for (const jobId of jobIds) {
    s.jobs++;
    try {
      // Always read the real check-in list — only close a line when HireHop
      // shows the item actually back, never just because the job status moved.
      const short = new Map(); // LIST_ID → row
      const rows = await fetchCheckInList(jobId);
      for (const r of rows) {
        if (MD_CHECK_TYPES.has(Number(r.TYPE)) && Number(r.remain) > 0) short.set(String(r.LIST_ID), r);
      }

      // All auto-rows for this job (any status) so we never re-create one staff have moved on
      const existing = await sbRequest("GET",
        `/${MD_TABLE}?job_number=eq.${encodeURIComponent(jobId)}&hh_list_id=not.is.null&select=id,hh_list_id,status,quantity,memo,Comments,hh_returned_at`);
      const byList = new Map((existing || []).map(r => [String(r.hh_list_id), r]));

      for (const [listId, r] of short) {
        const qty  = Number(r.remain);
        const memo = `${qty} of ${Number(r.ordered)} not returned (HireHop check-in)`;
        const ex   = byList.get(listId);
        if (!ex) {
          if (!riJobs.has(jobId)) continue; // only log new lines while job is Returned Incomplete
          await sbRequest("POST", `/${MD_TABLE}`, {
            type: "Missing", date: uaeToday(), status: "Identified",
            job_number: jobId, company: riJobs.get(jobId) ?? null,
            title: String(r.TITLE || "").trim() || null,
            quantity: qty, hh_list_id: Number(listId), memo,
            created_by: "HireHop sync",
            Comments: [],
          });
          s.inserted++;
        } else if (mdIsOpen(ex.status) && Number(ex.quantity) !== qty) {
          const patch = { quantity: qty, memo, updated_at: new Date().toISOString() };
          // Staff are already working this line — leave a trail of the change
          if (ex.status !== "Identified") {
            patch.Comments = appendComment(ex.Comments, `HireHop quantity changed ${ex.quantity} → ${qty}`);
          }
          await sbRequest("PATCH", `/${MD_TABLE}?id=eq.${ex.id}`, patch);
          s.updated++;
        }
      }

      // Open auto-rows whose item is no longer short → Rectified
      for (const ex of existing || []) {
        if (!mdIsOpen(ex.status) || short.has(String(ex.hh_list_id))) continue;
        await sbRequest("PATCH", `/${MD_TABLE}?id=eq.${ex.id}`, {
          status: "Rectified",
          Comments: appendComment(ex.Comments, "Checked back in on HireHop — closed automatically"),
          updated_at: new Date().toISOString(),
        });
        s.closed++;
      }

      // Invoiced auto-rows whose item is now back → flag once, status untouched
      for (const ex of existing || []) {
        if (ex.status !== "Invoiced" || ex.hh_returned_at || short.has(String(ex.hh_list_id))) continue;
        await sbRequest("PATCH", `/${MD_TABLE}?id=eq.${ex.id}`, {
          hh_returned_at: new Date().toISOString(),
          Comments: appendComment(ex.Comments, MD_RETURNED_COMMENT),
          updated_at: new Date().toISOString(),
        });
        s.returned++;
      }
    } catch (e) {
      if (e instanceof HireHopBusy) {
        s.busy.push(jobId);
        console.warn(`  ⏳ Missing items, job ${jobId}: HireHop busy (${e.message}) — will retry next run`);
        continue;
      }
      // Token refused: stop here, main() reports it once for the whole run
      if (e.message.includes("HIREHOP_TOKEN")) throw e;
      s.failed++;
      console.error(`  ❌ Missing items, job ${jobId}:`, e.message);
      await sbReportSyncError(e.message, `Missing items — job ${jobId}`);
    }
  }

  console.log(`  Jobs checked: ${s.jobs}, new: ${s.inserted}, updated: ${s.updated}, closed: ${s.closed}, returned (invoiced): ${s.returned}, failed: ${s.failed}, busy (skipped): ${s.busy.length}`);
  return s;
}

// ── Canonical value for change detection (mirrors jCanonicalUploadValue) ───
function canonical(v, col) {
  if (v == null) return "";
  let s = String(v).trim();
  if (!s) return "";
  // Numbers
  if (/^(total|net invoiced|tax|invoiced|credits|uninvoiced|costs|unapproved costs|profit|margin|paid)$/i.test(col)) {
    const n = Number(s.replace(/[\sAED£$€]/gi, ""));
    if (!isNaN(n)) return String(Number(n.toFixed(2)));
  }
  // Dates
  if (DATE_COLS.has(col.toLowerCase())) {
    const m = s.match(/^(\d{4}-\d{2}-\d{2})/);
    if (m) return m[1];
  }
  return s.toLowerCase().replace(/\s+/g, " ");
}

function hasChanges(existing, payload) {
  for (const [col, newVal] of Object.entries(payload)) {
    if (col === "Job") continue;
    if (canonical(existing[col], col) !== canonical(newVal, col)) return true;
  }
  return false;
}

// ── Main ───────────────────────────────────────────────────────────────────
async function main() {
  console.log("=== HireHop → Supabase Sync ===\n");

  // 1. Authenticate + fetch (API token; password login only if the token is refused)
  console.log(`HireHop auth: ${hhAuth.mode === "token" ? "API token" : "password login (no HIREHOP_TOKEN set)"}`);
  const { from, upto } = getDateRange();
  console.log(`\nFetching report: ${from} → ${upto}`);
  const rows           = await fetchReport(from, upto);
  tdraKey = findTdraKey(rows);
  if (tdraKey) {
    const filled = rows.filter(r => String(r[tdraKey] ?? "").trim()).length;
    console.log(`  TDRA License field: ${tdraKey} (${filled} job(s) filled)`);
  } else {
    const custom = [...new Set(rows.flatMap(r => Object.keys(r || {}).filter(k => k.startsWith("~"))))];
    console.warn(`  ⚠ No TDRA License custom field in the report. Custom fields seen: ${custom.join(", ") || "none"}`);
  }

  // 2. Sync to Supabase — one read per table, compare in memory, one write per table
  console.log(`\nSyncing to Supabase (${J_TABLE})...`);
  const summary = { inserted: 0, updated: 0, unchanged: 0, skipped: 0, failed: 0,
                    costWritten: 0, costPreserved: 0, costSkipped: 0, costUnchanged: 0, errors: [] };

  // De-duplicate the report on Job (last row wins, as the old row-by-row loop
  // did) — an upsert batch may not touch the same row twice.
  const wanted = new Map();   // jobId → { row, payload }
  for (const row of rows) {
    const payload = transformRow(row);
    const jobId   = payload["Job"];
    // Skip rows with no Company or Job ID (mirrors HTML logic)
    if (!jobId || !payload["Company"]) { summary.skipped++; continue; }
    payload["Job"] = String(jobId);   // "Job" is a text column — keep keys uniform
    wanted.set(payload["Job"], { row, payload });
  }

  const [existingJobs, existingCostings] = await Promise.all([
    sbFetchAll(J_TABLE, "*"),
    sbFetchAll(JC_TABLE, 'Job,"Job Cost",Profit'),
  ]);
  const jobsByNo     = new Map(existingJobs.map(j => [String(j.Job), j]));
  const costingsByNo = new Map(existingCostings.map(c => [String(c.Job), c]));
  console.log(`  Read ${existingJobs.length} jobs and ${existingCostings.length} costings from Supabase`);

  const jobWrites = [], costWrites = [];
  const newJobs = new Set();
  for (const [jobId, { row, payload }] of wanted) {
    const existing = jobsByNo.get(jobId);
    if (!existing) { jobWrites.push(payload); newJobs.add(jobId); }
    else if (hasChanges(existing, payload)) jobWrites.push(payload);
    else summary.unchanged++;

    // JobCostings fallback fill (HireHop "Known Job Costs" → Job Cost / Profit).
    const costing = planCosting(row, payload, costingsByNo.get(jobId), summary);
    if (costing) costWrites.push(costing);
  }

  const noteFailures = async (failures, label) => {
    for (const { row, error } of failures) {
      summary.failed++;
      summary.errors.push(`${label} ${row.Job}: ${error.message}`);
      console.error(`  ❌ ${label} ${row.Job}:`, error.message);
      await sbReportSyncError(error.message, `${label} ${row.Job}`);
    }
  };

  const jobFailures = await sbUpsertBatch(J_TABLE, jobWrites);
  const failedJobs  = new Set(jobFailures.map(f => f.row.Job));
  for (const p of jobWrites) {
    if (failedJobs.has(p.Job)) continue;
    if (newJobs.has(p.Job)) summary.inserted++; else summary.updated++;
  }
  await noteFailures(jobFailures, "Job");

  const costFailures = await sbUpsertBatch(JC_TABLE, costWrites);
  summary.costWritten = costWrites.length - costFailures.length;
  await noteFailures(costFailures, "Job costing");

  // 2b. Missing items on Returned Incomplete jobs (own try so it can never break the Jobs sync)
  let md = null;
  try {
    md = await syncMissingItems(rows);
  } catch (e) {
    console.error("  ❌ Missing items sync:", e.message);
    await sbReportSyncError(e.message, "Missing items sync");
  }

  // 3. If there were row-level failures, write one summary error to SyncErrors
  if (summary.failed > 0) {
    await sbReportSyncError(
      `${summary.failed} job(s) failed to sync. First error: ${summary.errors[0]}`,
      `${summary.inserted} inserted, ${summary.updated} updated, ${summary.unchanged} unchanged`
    );
  }

  // 4. Report
  console.log("\n=== Sync complete ===");
  console.log(`  Inserted:  ${summary.inserted}`);
  console.log(`  Updated:   ${summary.updated}`);
  console.log(`  Unchanged: ${summary.unchanged}`);
  console.log(`  Skipped:   ${summary.skipped}`);
  console.log(`  Failed:    ${summary.failed}`);
  console.log(`  Costs written:   ${summary.costWritten}`);
  console.log(`  Costs preserved: ${summary.costPreserved} (existing non-zero left intact)`);
  console.log(`  Costs unchanged: ${summary.costUnchanged} (already up to date)`);
  console.log(`  Costs skipped:   ${summary.costSkipped} (no HireHop value)`);
  if (summary.errors.length) {
    console.log("\nErrors:");
    summary.errors.forEach(e => console.log(" ", e));
  }

  // 4. Write sync run record
  await sbWriteSyncRun(
    summary.failed === 0 ? "success" : "partial",
    summary.failed === 0
      ? `${summary.inserted} inserted, ${summary.updated} updated, ${summary.unchanged} unchanged${hhAuthNote()}`
        + (md && md.busy.length ? ` · missing-items check skipped (HireHop busy) for job ${md.busy.join(", ")}` : "")
      : `${summary.failed} failed. ${summary.errors[0] || ''}`
  );

  // 5. Save a local CSV backup as well
  const now      = new Date();
  const stamp    = `${now.getFullYear()}${String(now.getMonth()+1).padStart(2,"0")}${String(now.getDate()).padStart(2,"0")}`;
  const filename = path.join(__dirname, `Job_Income_${stamp}.csv`);
  const cols     = ["Job","Job name","Company","Created on","Outgoing","Returning","Total","Job type","Status"];
  const csvLines = [cols.join(",")];
  for (const row of rows) {
    const p = transformRow(row);
    csvLines.push(cols.map(c => {
      const v = String(p[c] ?? "");
      return (v.includes(",") || v.includes('"')) ? `"${v.replace(/"/g,'""')}"` : v;
    }).join(","));
  }
  fs.writeFileSync(filename, csvLines.join("\r\n"), "utf8");
  console.log(`\n  CSV backup: ${filename}`);
}

main().catch(async err => {
  console.error("\n❌ Fatal error:", err.message);
  await sbReportSyncError(err.message, "Fatal — sync did not complete").catch(() => {});
  await sbWriteSyncRun("failure", err.message).catch(() => {});
  process.exit(1);
});
