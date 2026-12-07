// routes/subscriptions.js — Lokaal subscriptions (Pricing Plans on the "register" site, Home1 for now)
//
//   GET /api/subscriptions?debug=1   -> recent Pricing Plans orders with plan, status, dates and form answers
//   GET /api/subscriptions?sync=1    -> run the Featured switch now and show what it did
//   GET /api/subscriptions           -> report from the last automatic run
// Phone numbers and emails are masked, because this page is public.
//
// FEATURED SWITCH (runs on start-up and every few minutes):
//   Active orders for the plans in config/subscriptions.json "featuredPlans" -> their Listing Code (checkout form)
//   -> the listing with that Listing Code in any "featuredTargets" collection gets Featured = on and Featured Until = paid-through date.
//   When the order is canceled or ends, Featured is turned off again.
//   A listing you feature by hand (Featured on, Featured Until empty) is never turned off by this.
//
// DEALER PLANS: Active orders for plans whose name says how many spots, e.g. "Vehicle Dealer, Lot (15 Spots)"
//   or "… (15 Spots, 2 Regions)" (or listed in config "dealerPlans") -> the Dealer Code typed at checkout
//   -> that dealer's Spots / Regions / Plan on the Dealers collection (routes/addlisting.js). Codes are never shown here.
//
// LISTING CODES: every listing with an empty Listing Code gets the next code for its collection,
//   e.g. PR-1001, PR-1002 ("prefix" in featuredTargets). Codes you typed yourself are kept.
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


// ================= FEATURED SWITCH =================
const norm = (s) => String(s || "").toLowerCase().replace(/[^a-z0-9]/g, "");
const DATA = "/wix-data/v2";
const subCache = new Map(); // submissionId -> listing code ("" if none)
let lastRun = { at: null, running: false, report: null };

function fieldKey(coll, names) {
  const fields = (coll && coll.fields) || [];
  for (const w of names) {
    const f = fields.find((x) => norm(x.displayName) === norm(w) || norm(x.key) === norm(w));
    if (f) return f.key;
  }
  return null;
}
function codeFrom(answers) {
  if (!answers || typeof answers !== "object") return "";
  const keys = Object.keys(answers);
  const k = keys.find((x) => /listing.?code/i.test(x)) || keys.find((x) => /code/i.test(x));
  return k ? String(answers[k] || "").trim() : "";
}
function dateMs(v) {
  if (!v) return null;
  const t = Date.parse(typeof v === "object" ? v.$date || "" : v);
  return isFinite(t) ? t : null;
}

// how many spots / regions a plan gives: config "dealerPlans": [{ "plan": "...", "spots": 15, "regions": 1 }] wins,
// otherwise read from the plan name: "(15 Spots)", "30 listings", "2 Regions", "x2". null = not a dealer plan.
function dealerPlanInfo(name, cfg) {
  const n = norm(name);
  const own = (cfg.dealerPlans || []).find((p) => norm(p.plan) === n);
  if (own) return { spots: Number(own.spots) || 0, regions: Math.max(1, Number(own.regions) || 1) };
  const m = String(name || "").match(/(\d+)\s*(spots?|listings?|vehicles|units|properties)\b/i);
  if (!m) return null;
  const r = String(name).match(/(\d+)\s*regions?\b/i) || String(name).match(/[x×]\s*(\d)\b/i);
  return { spots: Number(m[1]), regions: r ? Math.max(1, Number(r[1])) : 1 };
}

async function allOrders(c) {
  const out = [];
  for (let offset = 0; offset < 1000; offset += 50) {
    const r = await wix(c, "GET", `/pricing-plans/v2/orders?limit=50&offset=${offset}`);
    const page = r.orders || [];
    out.push(...page);
    if (page.length < 50) break;
  }
  return out;
}

async function runSync() {
  if (lastRun.running) return lastRun.report || { note: "already running" };
  lastRun.running = true;
  const rep = { at: new Date().toISOString(), activeCodes: [], targets: [], changes: [], errors: [] };
  try {
    const cfg = readJson("subscriptions.json") || {};
    const plans = (cfg.featuredPlans || ["Featured Listing", "Featured Commercial Listing"]).map(norm);
    const c = creds(cfg.registerDomain || "lokaalhome1.com");
    if (c.error) throw new Error(c.error);

    // 1. active Featured orders -> listing codes -> paid-through date (dealer plans -> dealerActive)
    const active = new Map(); // normalized code -> { code, until }
    const dealerActive = new Map(); // normalized Dealer Code -> { spots, regions, plan, until }
    for (const o of await allOrders(c)) {
      if (o.status !== "ACTIVE") continue;
      const dealerPlan = plans.includes(norm(o.planName)) ? null : dealerPlanInfo(o.planName, cfg);
      if (dealerPlan) {
        const subId = o.formData && o.formData.submissionId;
        if (!subId) { rep.errors.push(`dealer order ${o.id.slice(0, 8)} has no form answers (no Dealer Code)`); continue; }
        let code = subCache.get(subId);
        if (code === undefined) {
          try {
            const s = await wix(c, "GET", `/form-submission-service/v4/submissions/${subId}`);
            code = codeFrom(s.submission && s.submission.submissions);
            subCache.set(subId, code);
          } catch (e) { rep.errors.push(`form answers for dealer order ${o.id.slice(0, 8)}: ${e.message.slice(0, 120)}`); continue; }
        }
        if (!code) { rep.errors.push(`dealer order ${o.id.slice(0, 8)}: Dealer Code left blank`); continue; }
        const until = (o.currentCycle && o.currentCycle.endedDate) || o.endDate || null;
        const prev = dealerActive.get(norm(code));
        // two plans at once (upgrade before the old one ended): the bigger one counts
        if (!prev || dealerPlan.spots > prev.spots || (dealerPlan.spots === prev.spots && dealerPlan.regions > prev.regions))
          dealerActive.set(norm(code), { spots: dealerPlan.spots, regions: dealerPlan.regions, plan: o.planName, until });
        continue;
      }
      if (!plans.includes(norm(o.planName))) continue;
      const subId = o.formData && o.formData.submissionId;
      if (!subId) { rep.errors.push(`order ${o.id.slice(0, 8)} has no form answers (no Listing Code)`); continue; }
      let code = subCache.get(subId);
      if (code === undefined) {
        try {
          const s = await wix(c, "GET", `/form-submission-service/v4/submissions/${subId}`);
          code = codeFrom(s.submission && s.submission.submissions);
          subCache.set(subId, code);
        } catch (e) { rep.errors.push(`form answers for order ${o.id.slice(0, 8)}: ${e.message.slice(0, 120)}`); continue; }
      }
      if (!code) { rep.errors.push(`order ${o.id.slice(0, 8)}: Listing Code left blank`); continue; }
      const until = (o.currentCycle && o.currentCycle.endedDate) || o.endDate || null;
      const prev = active.get(norm(code));
      if (!prev || (dateMs(until) || Infinity) > (dateMs(prev.until) || 0)) active.set(norm(code), { code, until, plan: o.planName });
    }
    rep.activeCodes = [...active.values()].map((x) => ({ code: x.code, plan: x.plan, until: x.until }));

    // 2. walk each listing collection and switch Featured on/off
    const targets = cfg.featuredTargets || [];
    const matched = new Set();
    for (const t of targets) {
      const d = { domain: t.domain, collection: t.collectionName, checked: 0, errors: [] };
      rep.targets.push(d);
      const tc = creds(t.domain);
      if (tc.error) { d.errors.push(tc.error); continue; }
      let coll;
      try {
        const list = (await wix(tc, "GET", `${DATA}/collections?paging.limit=200`)).collections || [];
        coll = list.find((x) => norm(x.displayName) === norm(t.collectionName)) || list.find((x) => norm(x.id) === norm(t.collectionName));
      } catch (e) { d.errors.push("collections: " + e.message.slice(0, 150)); continue; }
      if (!coll) { d.errors.push("collection not found"); continue; }
      const kCode = fieldKey(coll, ["Listing Code", "listingCode", "code"]);
      const kFeat = fieldKey(coll, ["Featured"]);
      const kUntil = fieldKey(coll, ["Featured Until", "featuredUntil"]);
      d.fields = { listingCode: kCode, featured: kFeat, featuredUntil: kUntil };
      if (!kCode || !kFeat) { d.errors.push("needs Listing Code and Featured columns"); continue; }

      let rows = [];
      try {
        for (let offset = 0; offset < 3000; offset += 100) {
          const r = await wix(tc, "POST", `${DATA}/items/query`, { dataCollectionId: coll.id, query: { paging: { limit: 100, offset } } });
          const page = r.dataItems || [];
          rows.push(...page);
          if (page.length < 100) break;
        }
      } catch (e) { d.errors.push("items: " + e.message.slice(0, 150)); continue; }

      // give listings without a code the next number for this collection's prefix
      const prefix = String(t.prefix || "").toUpperCase();
      if (prefix && cfg.autoCodes !== false) {
        const re = new RegExp("^" + prefix + "-?(\\d+)$", "i");
        let next = Math.max(Number(cfg.firstCodeNumber) || 1001, 0);
        for (const item of rows) {
          const m = String((item.data || {})[kCode] || "").trim().match(re);
          if (m) next = Math.max(next, Number(m[1]) + 1);
        }
        const blank = rows.filter((item) => !String((item.data || {})[kCode] || "").trim())
          .sort((a, b) => (dateMs((a.data || {})._createdDate) || 0) - (dateMs((b.data || {})._createdDate) || 0));
        d.newCodes = 0;
        for (const item of blank) {
          const data = item.data || {};
          const code = `${prefix}-${next}`;
          const id = item.id || data._id;
          try {
            await wix(tc, "PUT", `${DATA}/items/${id}`, { dataCollectionId: coll.id, dataItem: { id, data: { ...data, [kCode]: code } } });
            data[kCode] = code;
            next++;
            d.newCodes++;
            rep.changes.push(`CODE ${code} · ${t.collectionName}${data.title ? " · " + data.title : ""}`);
          } catch (e) { d.errors.push(`code for ${data.title || id}: ${e.message.slice(0, 150)}`); break; }
        }
      }

      for (const item of rows) {
        const data = item.data || {};
        const code = norm(data[kCode]);
        if (!code) continue;
        d.checked++;
        const on = data[kFeat] === true;
        const untilNow = kUntil ? dateMs(data[kUntil]) : null;
        const a = active.get(code);
        let next = null;
        if (a) {
          matched.add(code);
          const want = a.until ? dateMs(a.until) : null;
          if (!on || (kUntil && want !== untilNow)) {
            next = { ...data, [kFeat]: true };
            if (kUntil) next[kUntil] = a.until ? { $date: new Date(a.until).toISOString() } : null;
          }
        } else if (on && untilNow) {
          // was turned on by a subscription that is no longer active
          next = { ...data, [kFeat]: false };
          if (kUntil) next[kUntil] = null;
        }
        if (!next) continue;
        const id = item.id || data._id;
        try {
          await wix(tc, "PUT", `${DATA}/items/${id}`, { dataCollectionId: coll.id, dataItem: { id, data: next } });
          rep.changes.push(`${next[kFeat] ? "ON " : "OFF"} ${data[kCode]} · ${t.collectionName}${data.title ? " · " + data.title : ""}`);
        } catch (e) { d.errors.push(`update ${data[kCode]}: ${e.message.slice(0, 150)}`); }
      }
    }
    for (const [code, a] of active) if (!matched.has(code)) rep.errors.push(`Listing Code "${a.code}" is paid for but no listing has it`);

    // 3. dealer and agent plans -> Spots on the Dealers collection
    rep.dealers = await require("./addlisting").applyDealerPlans(dealerActive, rep);
  } catch (e) { rep.errors.push(e.message); }
  lastRun = { at: rep.at, running: false, report: rep };
  return rep;
}

// run 20 s after start-up, then every few minutes
const MINUTES = Math.max(1, Number((readJson("subscriptions.json") || {}).syncMinutes) || 5);
setTimeout(() => runSync().catch(() => {}), 20000);
setInterval(() => runSync().catch(() => {}), MINUTES * 60000);

router.get("/", async (req, res, next) => {
  if (req.query.debug) return next();
  res.set("Cache-Control", "no-store");
  if (req.query.sync) return res.json(await runSync());
  res.json({ everyMinutes: MINUTES, lastRun: lastRun.report || "not run yet (runs 20 seconds after start-up)" });
});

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
