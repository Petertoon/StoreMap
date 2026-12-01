// routes/subscriptions.js — Lokaal subscriptions (Pricing Plans on the "register" site, Home1 for now)
//
// STEP 1 (this file): read-only debug view, so we can see how Wix stores an order and its form answers.
//   GET /api/subscriptions?debug=1   -> recent Pricing Plans orders with plan, status, dates and form answers
// Phone numbers and emails are masked, because this page is public.
// Nothing here changes any data. Step 2 will turn Featured on/off from these orders.
//
// Uses the "Lokaal Server" key (WIX_API_KEY_SERVER) and the register site from config/subscriptions.json.

const express = require("express");
const fs = require("fs");
const path = require("path");
const router = express.Router();
const CONFIG_DIR = path.join(__dirname, "..", "config");

const bareDomain = (d) => String(d || "").toLowerCase().replace(/^https?:\/\//, "").replace(/^www\./, "").replace(/\/.*$/, "");
function readJson(file) { try { return JSON.parse(fs.readFileSync(path.join(CONFIG_DIR, file), "utf8")); } catch (e) { return null; } }

function creds(domain) {
  const want = bareDomain(domain);
  const cfg = readJson("sites.json");
  const list = Array.isArray(cfg) ? cfg : (cfg && cfg.sites) || [];
  const match = list.find((s) => bareDomain(s.domain) === want);
  if (!match) return { error: `no site with domain ${want} in config/sites.json` };
  const c = {
    apiKey: process.env.WIX_API_KEY_SERVER || process.env[match.apiKeyEnv],
    accountId: process.env[match.accountIdEnv],
    siteId: process.env[match.siteIdEnv],
    keyUsed: process.env.WIX_API_KEY_SERVER ? "server key" : "site key",
  };
  if (!c.apiKey || !c.accountId || !c.siteId) return { error: `Wix env vars for ${want} not all set on Render` };
  return c;
}

async function wix(c, method, url, body) {
  const res = await fetch("https://www.wixapis.com" + url, {
    method,
    headers: { "Content-Type": "application/json", Authorization: c.apiKey, "wix-account-id": c.accountId, "wix-site-id": c.siteId },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${res.status} ${text.slice(0, 300)}`);
  return text ? JSON.parse(text) : {};
}

// Hide personal details on the public debug page
function mask(v) {
  if (v == null) return v;
  if (typeof v === "object") { const o = Array.isArray(v) ? [] : {}; for (const k in v) o[k] = mask(v[k]); return o; }
  const s = String(v);
  if (/@/.test(s)) return s.replace(/^(.).*(@.*)$/, "$1***$2");
  if (/^\+?[\d\s().-]{7,}$/.test(s)) return "***-" + s.replace(/\D/g, "").slice(-4);
  return v;
}

router.get("/", async (req, res) => {
  res.set("Cache-Control", "no-store");
  const cfg = readJson("subscriptions.json") || {};
  const domain = cfg.registerDomain || "lokaalhome1.com";
  const c = creds(domain);
  if (c.error) return res.json({ registerDomain: domain, error: c.error });
  const out = { registerDomain: domain, keyUsed: c.keyUsed, plans: [], orders: [], errors: [] };

  // plans (names + ids)
  try {
    const p = await wix(c, "GET", "/pricing-plans/v2/plans?limit=50");
    out.plans = (p.plans || []).map((x) => ({ id: x.id, name: x.name, formId: x.formId || null }));
  } catch (e) { out.errors.push("plans: " + e.message); }

  // orders (newest first)
  let orders = [];
  try {
    const o = await wix(c, "GET", "/pricing-plans/v2/orders?limit=20&sorting.fieldName=createdDate&sorting.order=DESC");
    orders = o.orders || [];
  } catch (e) { out.errors.push("orders: " + e.message); }

  for (const o of orders) {
    const row = {
      id: o.id,
      plan: o.planName,
      planId: o.planId,
      status: o.status,
      lastPaymentStatus: o.lastPaymentStatus,
      startDate: o.startDate,
      endDate: o.endDate || null,
      created: o.createdDate,
      buyer: o.buyer ? { memberId: o.buyer.memberId || null, contactId: o.buyer.contactId || null } : null,
      formData: mask(o.formData || null),
      submission: null,
    };
    // the answers people typed (Listing Code etc.) live in a Wix Forms submission
    const subId = o.formData && (o.formData.submissionId || o.formData.submission_id);
    if (subId) {
      try {
        const s = await wix(c, "GET", `/form-submission-service/v4/submissions/${subId}`);
        row.submission = mask((s.submission && s.submission.submissions) || s.submission || s);
      } catch (e) { row.submissionError = e.message; }
    }
    out.orders.push(row);
  }

  // Pricing Plans checkout-form answers are saved as Wix Forms submissions. Try the known namespaces.
  out.formSubmissions = [];
  const namespaces = cfg.formNamespaces || ["wix.pricing_plans.v1.custom_form", "wix.pricing-plans.v1.custom_form", "wix.form_app.form"];
  for (const ns of namespaces) {
    try {
      const r = await wix(c, "POST", "/form-submission-service/v4/submissions/namespace/query", {
        query: { filter: { namespace: ns }, sort: [{ fieldName: "createdDate", order: "DESC" }], cursorPaging: { limit: 10 } },
      });
      const subs = r.submissions || [];
      out.formSubmissions.push({
        namespace: ns,
        count: subs.length,
        latest: subs.map((x) => ({
          id: x.id,
          formId: x.formId,
          created: x.createdDate,
          status: x.status,
          submitter: x.submitter || null,
          answers: mask(x.submissions || null),
          extendedFields: x.extendedFields ? Object.keys(x.extendedFields.namespaces || x.extendedFields) : null,
        })),
      });
    } catch (e) {
      out.formSubmissions.push({ namespace: ns, error: e.message.slice(0, 200) });
    }
  }
  res.json(out);
});

module.exports = router;
