import { google } from "googleapis";

// ─── Line Item Mappings (all keys lowercased for case-insensitive matching) ───

const REVENUE_MAP = {
  "additional deliverables": "additionalDeliverables",
  "additional location":     "additionalDeliverables",
  "creative removed":        "other",
  "deliverables approved":   "deliverablesApproved",
  "extra time on site":      "additionalDeliverables",
  "fewer deliverables":      "additionalDeliverables",
  "file":                    "other",
  "last minute reschedule":  "lastMinuteReschedule",
  "other":                   "other",
  "project cancelled":       "other",
  "project ordered":         "deliverablesApproved",
  "travel":                  "travel",
};

const EXPENSE_MAP = {
  "base amount":             "base",
  "additional deliverables": "additionalDeliverables",
  "last minute reschedule":  "lastMinuteReschedule",
  "travel":                  "travel",
  "\\n":                     "lastMinuteReschedule",
  "other":                   "other",
  "additional location":     "additionalDeliverables",
  "extra time on site":      "additionalDeliverables",
  "fewer deliverables":      "additionalDeliverables",
};

// ─── Country normalisation ────────────────────────────────────────────────────
const COUNTRY_MAP = {
  "us": "USA", "usa": "USA", "united states": "USA",
  "au": "Australia", "australia": "Australia",
  "uk": "UK", "gb": "UK", "united kingdom": "UK",
  "ca": "Canada", "canada": "Canada",
  "nz": "New Zealand", "new zealand": "New Zealand",
  "de": "Germany", "germany": "Germany",
  "fr": "France", "france": "France",
  "sg": "Singapore", "singapore": "Singapore",
  "ie": "Ireland", "ireland": "Ireland",
};
const normalizeCountry = raw => COUNTRY_MAP[(raw||"").trim().toLowerCase()] || (raw||"").trim();

// ─── Auth ─────────────────────────────────────────────────────────────────────
function getAuth() {
  const raw = process.env.GOOGLE_SERVICE_ACCOUNT_KEY;
  if (!raw) throw new Error("GOOGLE_SERVICE_ACCOUNT_KEY environment variable is not set.");
  return new google.auth.GoogleAuth({
    credentials: JSON.parse(raw),
    scopes: ["https://www.googleapis.com/auth/spreadsheets.readonly"],
  });
}

// ─── Get total row count for a tab ───────────────────────────────────────────
async function getRowCount(sheets, spreadsheetId, tabName) {
  const res = await sheets.spreadsheets.get({
    spreadsheetId,
    ranges: [tabName],
    includeGridData: false,
  });
  const sheet = res.data.sheets?.[0];
  return sheet?.properties?.gridProperties?.rowCount || 50000;
}

// ─── Fetch only the last N rows of a tab ─────────────────────────────────────
async function fetchTabRecent(sheets, spreadsheetId, tabName, maxRows = 15000) {
  const headerRes = await sheets.spreadsheets.values.get({
    spreadsheetId,
    range: `${tabName}!1:1`,
  });
  const headers = (headerRes.data.values?.[0] || []).map(h => h.trim());
  if (!headers.length) return [];

  const totalRows = await getRowCount(sheets, spreadsheetId, tabName);
  const startRow = Math.max(2, totalRows - maxRows + 1);
  const range = `${tabName}!${startRow}:${totalRows}`;

  const dataRes = await sheets.spreadsheets.values.get({ spreadsheetId, range });
  const rows = dataRes.data.values || [];

  return rows.map(row => {
    const obj = {};
    headers.forEach((h, i) => { obj[h] = (row[i] || "").trim(); });
    return obj;
  });
}

// ─── Parse date strings to YYYY-MM ───────────────────────────────────────────
function toYearMonth(dateStr) {
  if (!dateStr) return null;
  const s = dateStr.trim();
  const iso = s.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (iso) return `${iso[1]}-${iso[2]}`;
  const slash = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
  if (slash) return `${slash[3]}-${String(slash[1]).padStart(2,"0")}`;
  const d = new Date(s);
  if (!isNaN(d.getTime())) return `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,"0")}`;
  return null;
}

const SPREADSHEET_ID = "1JmvTv2QP1INdgvLIAoYBlnevvQKDmvnjsDxHyjQPTPg";
const MAX_ROWS = 15000;

// ─── Main Handler ─────────────────────────────────────────────────────────────
export default async function handler(req, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
  if (req.method === "OPTIONS") return res.status(200).end();

  try {
    const spreadsheetId = SPREADSHEET_ID;
    const auth = getAuth();
    const sheets = google.sheets({ version: "v4", auth });

    const [revenueRows, expenseRows] = await Promise.all([
      fetchTabRecent(sheets, spreadsheetId, "Revenue", MAX_ROWS),
      fetchTabRecent(sheets, spreadsheetId, "Expenses", MAX_ROWS),
    ]);

    const projectMeta = {};
    const ensureMeta = (row) => {
      const id = String(row["Project Id"] || row["Project ID"] || "").trim();
      if (!id) return null;
      if (!projectMeta[id]) {
        projectMeta[id] = {
          partner: row["Partner"] || "",
          product: row["Package"] || "",
          country: normalizeCountry(row["Country"] || ""),
          numImages: 0,
        };
      }
      const imgs = parseFloat(row["Images"] || "0");
      if (!isNaN(imgs) && imgs > projectMeta[id].numImages) projectMeta[id].numImages = imgs;
      return id;
    };

    const revenueByProjectMonth = {};
    for (const row of revenueRows) {
      const id = ensureMeta(row);
      if (!id) continue;
      const month = toYearMonth(row["Revenue Date"]) || "Unknown";
      const key = `${id}|${month}`;
      if (!revenueByProjectMonth[key]) {
        revenueByProjectMonth[key] = { id, month, approvals:0, revenue: { deliverablesApproved:0, additionalDeliverables:0, lastMinuteReschedule:0, travel:0, other:0 } };
      }
      const lineItem = (row["Revenue Line Item"] || "").trim().toLowerCase();
      if (lineItem === "deliverables approved") revenueByProjectMonth[key].approvals += 1;
      const mappedKey = REVENUE_MAP[lineItem];
      if (mappedKey) {
        const amount = parseFloat((row["Revenue Amount"] || "0").replace(/[$,]/g, "")) || 0;
        revenueByProjectMonth[key].revenue[mappedKey] += amount;
      }
    }

    const expensesByProjectMonth = {};
    for (const row of expenseRows) {
      const id = ensureMeta(row);
      if (!id) continue;
      const month = toYearMonth(row["Expense Date"]) || "Unknown";
      const key = `${id}|${month}`;
      if (!expensesByProjectMonth[key]) {
        expensesByProjectMonth[key] = { id, month, expenses: { base:0, additionalDeliverables:0, lastMinuteReschedule:0, travel:0, other:0 } };
      }
      const lineItem = (row["Expense Line Item"] || "").trim().toLowerCase();
      const mappedKey = EXPENSE_MAP[lineItem];
      if (mappedKey) {
        const amount = parseFloat((row["Expense Amount"] || "0").replace(/[$,]/g, "")) || 0;
        expensesByProjectMonth[key].expenses[mappedKey] += amount;
      }
    }

    const allKeys = new Set([...Object.keys(revenueByProjectMonth), ...Object.keys(expensesByProjectMonth)]);
    const result = [];
    for (const key of allKeys) {
      const [id, month] = key.split("|");
      const meta = projectMeta[id] || { partner:"", product:"", country:"", numImages:0 };
      const rev = revenueByProjectMonth[key]?.revenue || { deliverablesApproved:0, additionalDeliverables:0, lastMinuteReschedule:0, travel:0, other:0 };
      const exp = expensesByProjectMonth[key]?.expenses || { base:0, additionalDeliverables:0, lastMinuteReschedule:0, travel:0, other:0 };
      result.push({
        id: `${id}_${month}`,
        projectId: id,
        partner: meta.partner,
        product: meta.product,
        country: meta.country,
        numImages: meta.numImages,
        month,
        approvals: revenueByProjectMonth[key]?.approvals || 0,
        revenue: rev,
        expenses: exp,
      });
    }

    return res.status(200).json({ projects: result, count: result.length });

  } catch (err) {
    console.error("Sheets API error:", err);
    return res.status(500).json({ error: err.message || "Failed to fetch sheet data" });
  }
}