import { google } from "googleapis";

const SPREADSHEET_ID = "1JmvTv2QP1INdgvLIAoYBlnevvQKDmvnjsDxHyjQPTPg";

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
const normalizeCountry = raw => COUNTRY_MAP[str(raw).toLowerCase()] || str(raw);

const SOURCES = {
  rev:  { tab: "Rev - Data", cols: { partner: "A", pkg: "B", projectId: "E", lineItem: "H", amount: "J", date: "M", country: "Q" } },
  exp:  { tab: "Exp - Data", cols: { projectId: "A", type: "D", amount: "E", feeReason: "F", description: "H", scaffold: "N", partner: "O", created: "P" } },
  proj: { tab: "Projects",   cols: { projectId: "A", scaffold: "C", status: "E", assets: "H" } },
  map:  { tab: "Sheet6",     cols: { key: "B", raw: "D", clean: "E" } },
};

function str(v) { return v === null || v === undefined ? "" : String(v).trim(); }
function lc(v) { return str(v).toLowerCase(); }
function num(v) {
  if (typeof v === "number") return v;
  return parseFloat(str(v).replace(/[$,]/g, "")) || 0;
}

function toYearMonth(v) {
  if (typeof v === "number" && v > 0) {
    const d = new Date(Math.round((Math.floor(v) - 25569) * 86400000));
    return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
  }
  const s = str(v);
  if (!s) return null;
  const iso = s.match(/^(\d{4})-(\d{1,2})/);
  if (iso) return `${iso[1]}-${iso[2].padStart(2, "0")}`;
  const us = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})/);
  if (us) return `${us[3]}-${us[1].padStart(2, "0")}`;
  const d = new Date(s);
  if (!isNaN(d.getTime())) return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
  return null;
}

function getAuth() {
  const raw = process.env.GOOGLE_SERVICE_ACCOUNT_KEY;
  if (!raw) throw new Error("GOOGLE_SERVICE_ACCOUNT_KEY environment variable is not set.");
  return new google.auth.GoogleAuth({
    credentials: JSON.parse(raw),
    scopes: ["https://www.googleapis.com/auth/spreadsheets.readonly"],
  });
}

async function readTables(sheets) {
  const list = [];
  for (const [name, def] of Object.entries(SOURCES)) {
    for (const [field, col] of Object.entries(def.cols)) {
      list.push({ name, field, range: `'${def.tab}'!${col}2:${col}` });
    }
  }
  const res = await sheets.spreadsheets.values.batchGet({
    spreadsheetId: SPREADSHEET_ID,
    ranges: list.map(l => l.range),
    majorDimension: "COLUMNS",
    valueRenderOption: "UNFORMATTED_VALUE",
    dateTimeRenderOption: "SERIAL_NUMBER",
  });
  const cols = {};
  (res.data.valueRanges || []).forEach((vr, i) => {
    const { name, field } = list[i];
    (cols[name] = cols[name] || {})[field] = (vr.values && vr.values[0]) || [];
  });
  const tables = {};
  for (const name of Object.keys(SOURCES)) {
    const c = cols[name] || {};
    const n = Object.values(c).reduce((m, a) => Math.max(m, a.length), 0);
    const rows = new Array(n);
    for (let i = 0; i < n; i++) {
      const r = {};
      for (const f of Object.keys(c)) r[f] = c[f][i] === undefined ? "" : c[f][i];
      rows[i] = r;
    }
    tables[name] = rows;
  }
  return tables;
}

export function buildProjects({ rev, exp, proj, map }) {
  const pkgByRaw = new Map(), pkgByKey = new Map();
  for (const r of map) {
    const clean = str(r.clean);
    if (str(r.raw) && !pkgByRaw.has(lc(r.raw))) pkgByRaw.set(lc(r.raw), clean);
    if (str(r.key) && !pkgByKey.has(lc(r.key))) pkgByKey.set(lc(r.key), clean);
  }

  const scaffoldByProject = new Map();
  const approvedAssets = new Map();
  const scaffoldStats = new Map();
  for (const r of proj) {
    const id = str(r.projectId);
    if (!id) continue;
    if (!scaffoldByProject.has(id)) scaffoldByProject.set(id, str(r.scaffold));
    const assets = num(r.assets);
    if (lc(r.status) === "approved") approvedAssets.set(id, (approvedAssets.get(id) || 0) + assets);
    if (assets > 0) {
      const k = lc(r.scaffold);
      const s = scaffoldStats.get(k) || { sum: 0, count: 0 };
      s.sum += assets; s.count += 1;
      scaffoldStats.set(k, s);
    }
  }

  const projectMeta = {};
  const ensureMeta = (id, partner, product, country, images) => {
    if (!projectMeta[id]) {
      projectMeta[id] = { partner, product, country: normalizeCountry(country), numImages: 0 };
    }
    if (typeof images === "number" && !isNaN(images) && images > projectMeta[id].numImages) {
      projectMeta[id].numImages = images;
    }
  };

  const emptyRev = () => ({ deliverablesApproved: 0, additionalDeliverables: 0, lastMinuteReschedule: 0, travel: 0, other: 0 });
  const emptyExp = () => ({ base: 0, additionalDeliverables: 0, lastMinuteReschedule: 0, travel: 0, other: 0 });

  const RESCHEDULE_PARTNERS = new Set(["uber eats anz", "uber eats", "deliveroo"]);
  const revenueByKey = {};
  const countryByProject = new Map();
  for (const r of rev) {
    const id = str(r.projectId);
    if (!id) continue;
    const partner = str(r.partner);
    const li = lc(r.lineItem);

    let product;
    if (RESCHEDULE_PARTNERS.has(partner.toLowerCase()) && li === "last minute reschedule") {
      const sc = scaffoldByProject.get(id);
      product = sc !== undefined && pkgByRaw.has(lc(sc)) ? pkgByRaw.get(lc(sc)) : "#N/A";
    } else {
      product = pkgByRaw.get(lc(r.pkg)) ?? "";
    }

    const images = (li !== "deliverables approved" || partner.toLowerCase() === "wedding wire")
      ? 0 : (approvedAssets.get(id) || 0);

    ensureMeta(id, partner, product, r.country, images);
    if (!countryByProject.has(id) && str(r.country)) countryByProject.set(id, str(r.country));

    const month = toYearMonth(r.date) || "Unknown";
    const key = `${id}|${month}`;
    if (!revenueByKey[key]) revenueByKey[key] = { approvals: 0, revenue: emptyRev() };
    if (li === "deliverables approved") revenueByKey[key].approvals += 1;
    const mapped = REVENUE_MAP[li];
    if (mapped) revenueByKey[key].revenue[mapped] += num(r.amount);
  }

  const NO_IMAGE_PARTNERS = new Set(["rent.", "weddingwire"]);
  const expensesByKey = {};
  for (const r of exp) {
    const id = str(r.projectId);
    if (!id) continue;
    const partner = str(r.partner);
    const product = pkgByKey.get(`${partner}-${str(r.scaffold)}`.toLowerCase()) ?? "#N/A";

    const chosen = lc(r.type) === "add-on" ? str(r.feeReason) : str(r.description);
    const li = (chosen === "" ? "Other" : chosen).toLowerCase();

    let images = null;
    if (!NO_IMAGE_PARTNERS.has(partner.toLowerCase()) && li === "base amount") {
      const sc = scaffoldByProject.get(id);
      const s = sc !== undefined ? scaffoldStats.get(lc(sc)) : undefined;
      if (s && s.count > 0) images = s.sum / s.count;
    }

    ensureMeta(id, partner, product, countryByProject.get(id) || "", images);

    const month = toYearMonth(r.created) || "Unknown";
    const key = `${id}|${month}`;
    if (!expensesByKey[key]) expensesByKey[key] = emptyExp();
    const mapped = EXPENSE_MAP[li];
    if (mapped) expensesByKey[key][mapped] += num(r.amount);
  }

  const allKeys = new Set([...Object.keys(revenueByKey), ...Object.keys(expensesByKey)]);
  const result = [];
  for (const key of allKeys) {
    const [id, month] = key.split("|");
    const meta = projectMeta[id] || { partner: "", product: "", country: "", numImages: 0 };
    result.push({
      id: `${id}_${month}`,
      projectId: id,
      partner: meta.partner,
      product: meta.product,
      country: meta.country,
      numImages: meta.numImages,
      month,
      approvals: revenueByKey[key]?.approvals || 0,
      revenue: revenueByKey[key]?.revenue || emptyRev(),
      expenses: expensesByKey[key] || emptyExp(),
    });
  }
  return result;
}

export default async function handler(req, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
  if (req.method === "OPTIONS") return res.status(200).end();

  try {
    const started = Date.now();
    const sheets = google.sheets({ version: "v4", auth: getAuth() });
    const tables = await readTables(sheets);
    const projects = buildProjects(tables);
    return res.status(200).json({
      projects,
      count: projects.length,
      rowsRead: { rev: tables.rev.length, exp: tables.exp.length, projects: tables.proj.length },
      ms: Date.now() - started,
    });
  } catch (err) {
    console.error("Sheets API error:", err);
    return res.status(500).json({ error: err.message || "Failed to fetch sheet data" });
  }
}
