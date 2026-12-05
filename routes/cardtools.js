// routes/cardtools.js — "Add Your Business Card" tool (public/add-card.html) and "Report this card" on the Biz Cards page
//
// GET  /api/card-tools/options             -> { categories:[{key,label,listings:[]}], moreTownsLink }
// POST /api/card-tools/photo?cat=KEY       -> { image }   (card picture into that site's Wix Media)
// POST /api/card-tools/add    { cat, name, phone, region, city, listing, trade, website, front, back }
// POST /api/card-tools/report { cat, card, reason, note }
// GET  /api/card-tools/debug               -> columns found on each site (no data shown)
//
// Free listing = one card, in the business's own town. The same phone number already listed
// (in any category) blocks a second free card; showing in more towns is a paid plan.
// Settings: config/cardtools.json. Card categories/sites come from config/bizcard-sites.json (same as the Biz Cards page).

const express = require("express");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");

const router = express.Router();
const CONFIG_DIR = path.join(__dirname, "..", "config");
const WIX = "https://www.wixapis.com";

const norm = (s) => String(s || "").toLowerCase().replace(/[^a-z0-9]/g, "");
const host = (u) => { try { return new URL(/^https?:/.test(u) ? u : "https://" + u).hostname.replace(/^www\./, "").toLowerCase(); } catch (e) { return String(u || "").toLowerCase(); } };
function readJson(file) { try { return JSON.parse(fs.readFileSync(path.join(CONFIG_DIR, file), "utf8")); } catch (e) { return null; } }
const CFG = () => Object.assign({ reportsDomain: "lokaalhome1.com", reportsCollection: "Card Reports", newCardsActive: true, moreTownsLink: "" }, readJson("cardtools.json") || {});
const SITES = () => (readJson("bizcard-sites.json") || []).filter((s) => s.domain && (s.collectionName || s.collectionId));
const digits = (p) => String(p || "").replace(/\D/g, "").replace(/^1(?=\d{10}$)/, "");
const cityKey = (c) => String(c || "").replace(/[,\s]+(tx|texas)\.?$/i, "").trim().toLowerCase();

// ---------- Wix connection (same matching as routes/bizcards.js) ----------
function credsFor(site) {
  const list = (() => { const c = readJson("sites.json"); return c ? (Array.isArray(c) ? c : c.sites || []) : []; })();
  const m = list.find((s) => (site.credsFrom && s.siteId === site.credsFrom) || host(s.domain) === host(site.domain)) || {};
  const c = {
    apiKey: process.env.WIX_API_KEY_SERVER || process.env[site.apiKeyEnv || m.apiKeyEnv],
    accountId: process.env[site.accountIdEnv || m.accountIdEnv],
    siteId: process.env[site.siteIdEnv || m.siteIdEnv],
  };
  if (!c.apiKey || !c.accountId || !c.siteId) throw new Error(`Render env vars for ${host(site.domain)} are not set`);
  return c;
}
async function wix(c, method, url, body) {
  const res = await fetch(WIX + url, { method, headers: { "Content-Type": "application/json", Authorization: c.apiKey, "wix-account-id": c.accountId, "wix-site-id": c.siteId }, body: body ? JSON.stringify(body) : undefined });
  const text = await res.text();
  if (!res.ok) throw new Error(`${res.status} ${text.slice(0, 300)}`);
  return text ? JSON.parse(text) : {};
}
const collCache = new Map();
async function collections(c, key) {
  const hit = collCache.get(key);
  if (hit && hit.at > Date.now() - 10 * 60 * 1000) return hit.list;
  const list = (await wix(c, "GET", "/wix-data/v2/collections?paging.limit=200")).collections || [];
  collCache.set(key, { at: Date.now(), list });
  return list;
}
async function findColl(c, key, name, id) {
  const list = await collections(c, key);
  if (id) return list.find((x) => x.id === id) || null;
  const n = norm(name);
  return list.find((x) => norm(x.displayName) === n) || list.find((x) => norm(x.id) === n) || null;
}
function field(coll, names) {
  const fs_ = (coll && coll.fields) || [];
  for (const w of names) {
    const f = fs_.find((x) => norm(x.displayName) === norm(w) || norm(x.key) === norm(w));
    if (f) return f;
  }
  return null;
}
async function queryAll(c, id) {
  const out = [];
  for (let offset = 0; offset < 3000; offset += 100) {
    const r = await wix(c, "POST", "/wix-data/v2/items/query", { dataCollectionId: id, query: { paging: { limit: 100, offset } } });
    const page = (r.dataItems || []).map((d) => Object.assign({}, d.data || {}, { _id: d.id }));
    out.push(...page);
    if (page.length < 100) break;
  }
  return out;
}
const refId = (v) => (v && typeof v === "object" ? v._id || v.id : v || "");

// the card collection's columns (configured "fields" keys win, like the Biz Cards page)
const CARD_FIELDS = {
  name: ["title", "name", "businessname", "business"], image: ["image", "front", "frontimage", "card", "cardfront", "photo"],
  back: ["backimage", "back", "cardback"], phone: ["phone", "phonenumber", "tel", "mobile"], city: ["city", "town"],
  region: ["region"], trade: ["trade", "service", "category", "type"], listing: ["listing", "listings"],
  website: ["website", "web", "url"], active: ["active", "approved", "show"],
  address: ["address", "location", "business address"],
  moreTowns: ["more towns", "moretowns", "extra towns"], moreActive: ["more towns active", "moretownsactive", "more towns paid"],
};
// looser matches (same as the Biz Cards page reads them), used when no exact column name is found
const CARD_LOOSE = { city: /^(?!more|extra)(city|by.?town|town)/i, region: /region/i, back: /back/i, website: /web.?site|url$/i, phone: /phone|tel|mobile|cell/i, image: /front|image|photo/i };
const CARD_CONFIG_KEYS = { back: "backImage" };
function cardMap(site, coll) {
  const m = {}, cf = site.fields || {}, fields = (coll && coll.fields) || [];
  for (const [k, names] of Object.entries(CARD_FIELDS)) {
    const ck = cf[k] || cf[CARD_CONFIG_KEYS[k]];
    let f = (ck && field(coll, [ck])) || field(coll, names);
    if (!f && CARD_LOOSE[k]) f = fields.find((x) => CARD_LOOSE[k].test(x.key) || CARD_LOOSE[k].test(x.displayName || "")) || null;
    m[k] = f ? { key: f.key, type: f.type } : null;
  }
  return m;
}
async function cardSite(key) {
  const site = SITES().find((s) => s.key === key);
  if (!site) { const e = new Error("Pick a category."); e.status = 400; throw e; }
  const c = credsFor(site);
  const coll = await findColl(c, site.key, site.collectionName, site.collectionId);
  if (!coll) throw new Error(`collection "${site.collectionName}" not found on ${site.domain}`);
  return { site, c, coll, map: cardMap(site, coll) };
}

// simple per-address limits
const hits = new Map();
function limited(kind, ip, max, minutes) {
  const k = kind + "|" + ip, now = Date.now(), list = (hits.get(k) || []).filter((t) => t > now - minutes * 60000);
  list.push(now); hits.set(k, list);
  return list.length > max;
}

// ---------- routes ----------
router.use(express.json({ limit: "100kb" }));

router.get("/options", async (req, res) => {
  try {
    const out = [];
    for (const site of SITES()) {
      const cat = { key: site.key, label: site.label, listings: [] };
      try {
        const c = credsFor(site);
        const lc = await findColl(c, site.key, site.listingsCollectionName || "Biz Listings");
        if (lc) {
          const rows = await queryAll(c, lc.id);
          cat.listings = rows.map((r) => ({ id: r._id, name: String(r.title || "").trim(), order: Number.isFinite(Number(r.order)) && r.order !== "" && r.order != null ? Number(r.order) : 9999 }))
            .filter((l) => l.name && !/^main( page)?$/i.test(l.name)).sort((a, b) => a.order - b.order || a.name.localeCompare(b.name)).map((l) => l.name);
        }
      } catch (e) { /* category still offered, just no listing list */ }
      out.push(cat);
    }
    const cfg = CFG();
    res.set("Cache-Control", "no-store").json({ categories: out, moreTownsLink: cfg.moreTownsLink || "",
      metroTowns: cfg.metroTowns || [], metroTownPrice: cfg.metroTownPrice || 15 });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.post("/photo", express.raw({ type: ["image/*", "application/octet-stream"], limit: "8mb" }), async (req, res) => {
  try {
    if (limited("photo", req.ip, 30, 60)) return res.status(429).json({ error: "Too many pictures for now. Try again later." });
    const site = SITES().find((s) => s.key === req.query.cat);
    if (!site) return res.status(400).json({ error: "Pick a category first." });
    if (!req.body || !req.body.length) return res.status(400).json({ error: "No picture received." });
    const c = credsFor(site);
    const mime = /^image\//.test(req.get("content-type") || "") ? req.get("content-type") : "image/jpeg";
    const fileName = "card-" + Date.now() + "-" + crypto.randomBytes(3).toString("hex") + ".jpg";
    const up = await wix(c, "POST", "/site-media/v1/files/generate-upload-url", { mimeType: mime, fileName });
    const put = await fetch(up.uploadUrl + (up.uploadUrl.includes("?") ? "&" : "?") + "filename=" + encodeURIComponent(fileName), { method: "PUT", headers: { "Content-Type": mime }, body: req.body });
    const text = await put.text();
    if (!put.ok) throw new Error(`upload ${put.status} ${text.slice(0, 200)}`);
    const file = JSON.parse(text).file || {};
    const im = (file.media && file.media.image && file.media.image.image) || {};
    const id = im.id || file.id;
    res.json({ image: id ? `wix:image://v1/${id}/${fileName}#originWidth=${im.width || 1400}&originHeight=${im.height || 800}` : file.url });
  } catch (e) { console.error("[card-tools] photo", e.message); res.status(500).json({ error: "The picture didn't upload. Try again." }); }
});

router.post("/add", async (req, res) => {
  try {
    if (limited("add", req.ip, 5, 60)) return res.status(429).json({ error: "Too many cards from this phone for now. Try again later." });
    const b = req.body || {};
    const name = String(b.name || "").trim().slice(0, 100);
    const phone = digits(b.phone);
    const city = String(b.city || "").trim(), region = String(b.region || "").trim();
    const img = (v) => (typeof v === "string" && /^(wix:image:\/\/|https:\/\/)/.test(v) ? v : "");
    if (!img(b.front)) return res.status(400).json({ error: "Take a picture of the front of your card." });
    if (!name) return res.status(400).json({ error: "Enter the business name." });
    if (phone.length !== 10) return res.status(400).json({ error: "Enter a 10-digit phone number." });
    if (!city) return res.status(400).json({ error: "Pick your town." });

    const target = await cardSite(b.cat);

    // one free card per phone number, in the business's own town (checked across every card category)
    for (const s of SITES()) {
      let t; try { t = s.key === target.site.key ? target : await cardSite(s.key); } catch (e) { continue; }
      if (!t.map.phone) continue;
      const rows = await queryAll(t.c, t.coll.id);
      const same = rows.find((r) => digits(r[t.map.phone.key]) === phone);
      if (!same) continue;
      const town = t.map.city ? String(same[t.map.city.key] || "") : "";
      if (town && cityKey(town) !== cityKey(city))
        return res.status(402).json({ error: `This phone number already has a free card in ${town}. Showing your card in another town is a paid plan.`, plans: true });
      return res.status(409).json({ error: `This phone number already has a card on Lokaal${town ? " in " + town : ""}. To change it, report the old card as out of date and add the new one, or contact Lokaal.` });
    }

    const m = target.map, data = {};
    const set = (k, v) => { if (m[k] && v !== undefined && v !== "") data[m[k].key] = v; };
    set("name", name);
    set("image", img(b.front));
    set("back", img(b.back));
    set("phone", `(${phone.slice(0, 3)}) ${phone.slice(3, 6)}-${phone.slice(6)}`);
    set("city", city);
    // no City column: the Biz Cards page reads the town from the address, so put the town there
    if (!m.city && m.address) data[m.address.key] = String(m.address.type || "").toUpperCase() === "ADDRESS"
      ? { formatted: `${city}, TX`, city, subdivision: "TX", country: "US" } : `${city}, TX`;
    set("region", region);
    set("trade", String(b.trade || "").trim().slice(0, 80));
    set("website", String(b.website || "").trim().slice(0, 200));
    if (m.active) data[m.active.key] = CFG().newCardsActive !== false;
    // upgrade: extra towns are saved now, and show once "More Towns Active" is ticked (after the plan is paid)
    const extra = (Array.isArray(b.moreTowns) ? b.moreTowns : []).map((t) => String(t).trim()).filter((t) => t && cityKey(t) !== cityKey(city)).slice(0, 20);
    if (extra.length) {
      if (!m.moreTowns) return res.status(500).json({ error: "More towns isn't set up yet — pick the free listing for now." });
      data[m.moreTowns.key] = extra.join(", ");
      if (m.moreActive) data[m.moreActive.key] = false;
    }
    if (m.listing && b.listing) {
      if (String(m.listing.type || "").toUpperCase().includes("REFERENCE")) {
        const lc = await findColl(target.c, target.site.key, target.site.listingsCollectionName || "Biz Listings");
        const row = lc ? (await queryAll(target.c, lc.id)).find((r) => norm(r.title) === norm(b.listing)) : null;
        if (row) data[m.listing.key] = String(m.listing.type).toUpperCase().includes("MULTI") ? [row._id] : row._id;
      } else data[m.listing.key] = String(b.listing).slice(0, 80);
    }
    const out = await wix(target.c, "POST", "/wix-data/v2/items", { dataCollectionId: target.coll.id, dataItem: { data } });
    if (b.wantsWebsite === true) {
      // "No website? We'll build one for you." — never blocks the card from saving
      websiteRequest({ name, phone: data[m.phone && m.phone.key] || phone, city, region, category: target.site.label || target.site.key,
        trade: String(b.trade || "").trim(), cardId: out.dataItem && out.dataItem.id }).catch((e) => console.error("[card-tools] website request", e.message));
    }
    res.json({ ok: true, id: out.dataItem && out.dataItem.id, live: !m.active || CFG().newCardsActive !== false, moreTowns: extra, upgradeLink: extra.length ? CFG().moreTownsLink || "" : "" });
  } catch (e) { console.error("[card-tools] add", e.message); res.status(e.status || 500).json({ error: e.status ? e.message : "Saving didn't work. Try again." }); }
});

// ---------- email to Lokaal (only when Gmail is set up on Render) ----------
async function sendEmail(subject, text) {
  if (!process.env.GMAIL_USER || !process.env.GMAIL_APP_PASSWORD) return false;
  let nodemailer; try { nodemailer = require("nodemailer"); } catch (e) { throw new Error('add "nodemailer" to package.json to send emails'); }
  const t = nodemailer.createTransport({ service: "gmail", auth: { user: process.env.GMAIL_USER, pass: process.env.GMAIL_APP_PASSWORD } });
  await t.sendMail({ from: `"Lokaal App" <${process.env.GMAIL_USER}>`, to: CFG().notifyEmail || process.env.GMAIL_USER, subject, text });
  return true;
}

// ---------- website requests: saved to a "Website Requests" collection on Home1, and emailed if Gmail is set up ----------
// Email needs: the "nodemailer" package, and Render env vars GMAIL_USER (the Gmail address) + GMAIL_APP_PASSWORD (a Google "app password").
async function websiteRequest(r) {
  const cfg = CFG();
  const when = new Date().toLocaleString("en-US", { timeZone: "America/Chicago" });
  const lines = [`Business: ${r.name}`, `Phone: ${r.phone}`, `Town: ${r.city}${r.region ? ", " + r.region : ""}`, `Category: ${r.category}`,
    r.trade ? `What they do: ${r.trade}` : "", `Sent: ${when}`].filter(Boolean);
  const jobs = [];
  // 1) the CMS collection (always works once the collection exists)
  jobs.push((async () => {
    const rc = credsFor({ domain: cfg.reportsDomain });
    const coll = await findColl(rc, "reports:" + cfg.reportsDomain, cfg.websiteRequestsCollection || "Website Requests");
    if (!coll) throw new Error(`no "${cfg.websiteRequestsCollection || "Website Requests"}" collection on ${cfg.reportsDomain}`);
    const want = { title: [["title", "business"], r.name], phone: [["phone"], r.phone], town: [["town", "city"], r.city], region: [["region"], r.region],
      category: [["category"], r.category], trade: [["what they do", "trade", "notes"], r.trade], cardId: [["card id", "cardid"], r.cardId || ""],
      status: [["status"], "New"] };
    const data = {};
    for (const [names, v] of Object.values(want)) { const f = field(coll, names); if (f && v) data[f.key] = v; }
    await wix(rc, "POST", "/wix-data/v2/items", { dataCollectionId: coll.id, dataItem: { data } });
  })());
  // 2) email to Lokaal (only if Gmail is set up on Render)
  jobs.push(sendEmail(`Website request: ${r.name} (${r.city})`, "A business asked Lokaal to build them a website.\n\n" + lines.join("\n")));
  const results = await Promise.allSettled(jobs);
  const bad = results.filter((x) => x.status === "rejected").map((x) => x.reason.message);
  if (bad.length) throw new Error(bad.join(" | "));
}

// ---------- restaurants: "Add Your Restaurant" + kitchen upgrades (public/add-restaurant.html) ----------
// Saved to a "Restaurant Sign-ups" collection on Home1 (menu photos included) and emailed if Gmail is set up.
// Lokaal builds the online menu from the photos, then adds the restaurant to the Restaurants page.
router.post("/restaurant-photo", express.raw({ type: ["image/*", "application/octet-stream"], limit: "8mb" }), async (req, res) => {
  try {
    if (limited("rphoto", req.ip, 40, 60)) return res.status(429).json({ error: "Too many pictures for now. Try again later." });
    if (!req.body || !req.body.length) return res.status(400).json({ error: "No picture received." });
    const c = credsFor({ domain: CFG().reportsDomain });
    const fileName = "menu-" + Date.now() + "-" + crypto.randomBytes(3).toString("hex") + ".jpg";
    const up = await wix(c, "POST", "/site-media/v1/files/generate-upload-url", { mimeType: "image/jpeg", fileName });
    const put = await fetch(up.uploadUrl + (up.uploadUrl.includes("?") ? "&" : "?") + "filename=" + encodeURIComponent(fileName), { method: "PUT", headers: { "Content-Type": "image/jpeg" }, body: req.body });
    const text = await put.text();
    if (!put.ok) throw new Error(`upload ${put.status} ${text.slice(0, 200)}`);
    const file = JSON.parse(text).file || {};
    const im = (file.media && file.media.image && file.media.image.image) || {};
    const id = im.id || file.id;
    res.json({ image: id ? `wix:image://v1/${id}/${fileName}#originWidth=${im.width || 1400}&originHeight=${im.height || 1800}` : file.url,
      url: id ? `https://static.wixstatic.com/media/${id}` : file.url });
  } catch (e) { console.error("[card-tools] restaurant photo", e.message); res.status(500).json({ error: "The picture didn't upload. Try again." }); }
});

router.post("/restaurant", async (req, res) => {
  try {
    if (limited("restaurant", req.ip, 5, 60)) return res.status(429).json({ error: "Too many requests from this phone for now. Try again later." });
    const b = req.body || {}, cfg = CFG();
    const s = (v, n) => String(v || "").trim().slice(0, n || 200);
    const name = s(b.name, 100), phone = digits(b.phone), listed = b.alreadyListed === true;
    const img = (v) => (typeof v === "string" && /^(wix:image:\/\/|https:\/\/)/.test(v) ? v : "");
    const menu = (Array.isArray(b.menu) ? b.menu : []).map(img).filter(Boolean).slice(0, 10);
    const wants = (Array.isArray(b.wants) ? b.wants : []).map((w) => s(w, 40)).filter(Boolean).slice(0, 5);
    if (!name) return res.status(400).json({ error: "Enter the restaurant's name." });
    if (phone.length !== 10) return res.status(400).json({ error: "Enter a 10-digit phone number." });
    if (!listed && !menu.length) return res.status(400).json({ error: "Add at least one picture of your menu." });
    if (!listed && (!s(b.address) || !s(b.city))) return res.status(400).json({ error: "Enter your address and pick your town." });
    if (listed && !wants.length) return res.status(400).json({ error: "Pick at least one upgrade." });

    const phoneText = `(${phone.slice(0, 3)}) ${phone.slice(3, 6)}-${phone.slice(6)}`;
    const rc = credsFor({ domain: cfg.reportsDomain });
    const coll = await findColl(rc, "reports:" + cfg.reportsDomain, cfg.restaurantSignupsCollection || "Restaurant Sign-ups");
    if (coll) {
      const want = {
        title: [["title", "restaurant", "name"], name], phone: [["phone"], phoneText], address: [["address"], s(b.address)],
        town: [["town", "city"], s(b.city)], region: [["region"], s(b.region)], cuisine: [["cuisine", "food type", "type"], s(b.cuisine, 80)],
        hours: [["hours"], s(b.hours, 400)], website: [["website", "online ordering"], s(b.website)], contact: [["contact name", "your name", "owner"], s(b.contact, 80)],
        email: [["email"], s(b.email, 120)], wants: [["upgrades", "wants", "interested in"], wants.join(", ")],
        listed: [["already listed", "alreadylisted"], listed], notes: [["notes", "note"], s(b.notes, 500)], status: [["status"], "New"],
      };
      const data = {};
      for (const [names, v] of Object.values(want)) { const f = field(coll, names); if (f && v !== "" && v !== undefined) data[f.key] = v; }
      const pf = field(coll, ["photo", "image", "restaurant photo"]); if (pf && img(b.photo)) data[pf.key] = img(b.photo);
      const mf = field(coll, ["menu photos", "menu", "menu pictures", "gallery"]);
      if (mf && menu.length) data[mf.key] = String(mf.type || "").toUpperCase().includes("GALLERY") ? menu.map((src, i) => ({ type: "image", src, title: `${name} menu page ${i + 1}` })) : menu[0];
      await wix(rc, "POST", "/wix-data/v2/items", { dataCollectionId: coll.id, dataItem: { data } });
    }
    const pics = (Array.isArray(b.menuUrls) ? b.menuUrls : []).filter((u) => /^https:\/\//.test(u)).slice(0, 10);
    const sent = await sendEmail(listed ? `Kitchen upgrade request: ${name}` : `New restaurant: ${name} (${s(b.city)})`, [
      listed ? "A restaurant already on Lokaal asked about kitchen upgrades." : "A restaurant asked to be added to Lokaal (free online menu).", "",
      `Restaurant: ${name}`, `Phone: ${phoneText}`, b.address ? `Address: ${s(b.address)}, ${s(b.city)}` : "", b.cuisine ? `Food: ${s(b.cuisine)}` : "",
      b.hours ? `Hours: ${s(b.hours, 400)}` : "", b.website ? `Website: ${s(b.website)}` : "", b.contact ? `Contact: ${s(b.contact)}` : "", b.email ? `Email: ${s(b.email)}` : "",
      wants.length ? `Interested in: ${wants.join(", ")}` : "Upgrades: none for now", b.notes ? `Notes: ${s(b.notes, 500)}` : "",
      pics.length ? "\nMenu pictures:\n" + pics.join("\n") : ""].filter(Boolean).join("\n")).catch((e) => { console.error("[card-tools] restaurant email", e.message); return false; });
    if (!coll && !sent) return res.status(500).json({ error: "Sign-ups aren't set up yet. Please call Lokaal." });
    res.json({ ok: true });
  } catch (e) { console.error("[card-tools] restaurant", e.message); res.status(500).json({ error: "That didn't go through. Try again." }); }
});

// "Report this card": saved to one "Card Reports" collection (on Home1) for you to review
router.post("/report", async (req, res) => {
  try {
    if (limited("report", req.ip, 5, 60)) return res.status(429).json({ error: "Thanks — we already got your reports. Try again later." });
    const b = req.body || {};
    const reason = String(b.reason || "").slice(0, 60);
    if (!reason || !b.card) return res.status(400).json({ error: "Pick a reason." });
    const t = await cardSite(b.cat);
    let card = {};
    try { card = (await wix(t.c, "GET", `/wix-data/v2/items/${encodeURIComponent(b.card)}?dataCollectionId=${encodeURIComponent(t.coll.id)}`)).dataItem.data || {}; } catch (e) {}
    const cfg = CFG();
    const rsite = { key: "reports", domain: cfg.reportsDomain };
    const rc = credsFor(rsite);
    const coll = await findColl(rc, "reports:" + cfg.reportsDomain, cfg.reportsCollection);
    if (!coll) return res.status(500).json({ error: "Reports aren't set up yet." });
    const val = (k) => (t.map[k] ? card[t.map[k].key] : "");
    const want = {
      title: [["title"], String(val("name") || "Business card")], reason: [["reason"], reason],
      note: [["note", "details", "comment"], String(b.note || "").slice(0, 500)], phone: [["phone"], String(val("phone") || "")],
      town: [["town", "city"], String(val("city") || "")], category: [["category"], t.site.label || t.site.key],
      cardId: [["card id", "cardid", "card"], String(b.card)], site: [["site", "domain"], t.site.domain],
      link: [["link", "card link"], `https://storemap-2g9i.onrender.com/bizcards?cat=${encodeURIComponent(t.site.key)}&card=${encodeURIComponent(b.card)}`],
    };
    const data = {};
    for (const [names, v] of Object.values(want)) { const f = field(coll, names); if (f && v) data[f.key] = v; }
    await wix(rc, "POST", "/wix-data/v2/items", { dataCollectionId: coll.id, dataItem: { data } });
    res.json({ ok: true });
  } catch (e) { console.error("[card-tools] report", e.message); res.status(e.status || 500).json({ error: e.status ? e.message : "The report didn't go through. Try again." }); }
});

router.get("/debug", async (req, res) => {
  const out = { cards: {}, reports: {} };
  for (const s of SITES()) {
    try { const t = await cardSite(s.key); out.cards[s.key] = { domain: s.domain, collection: t.coll.displayName || t.coll.id, columns: Object.fromEntries(Object.entries(t.map).map(([k, v]) => [k, v ? v.key : null])) }; }
    catch (e) { out.cards[s.key] = { domain: s.domain, error: e.message }; }
  }
  try {
    const cfg = CFG(), rc = credsFor({ domain: cfg.reportsDomain });
    const coll = await findColl(rc, "reports:" + cfg.reportsDomain, cfg.reportsCollection);
    const wr = await findColl(rc, "reports:" + cfg.reportsDomain, cfg.websiteRequestsCollection || "Website Requests");
    out.websiteRequests = { collection: wr ? wr.displayName : `make a "${cfg.websiteRequestsCollection || "Website Requests"}" collection on ${cfg.reportsDomain}`,
      email: process.env.GMAIL_USER && process.env.GMAIL_APP_PASSWORD ? `on, to ${cfg.notifyEmail}` : "off (GMAIL_USER / GMAIL_APP_PASSWORD not set)" };
    try { require.resolve("nodemailer"); } catch (e) { out.websiteRequests.email += " · nodemailer not installed"; }
    const rs = await findColl(rc, "reports:" + cfg.reportsDomain, cfg.restaurantSignupsCollection || "Restaurant Sign-ups");
    out.restaurantSignups = rs ? rs.displayName : `make a "${cfg.restaurantSignupsCollection || "Restaurant Sign-ups"}" collection on ${cfg.reportsDomain}`;
    out.reports = coll ? { domain: cfg.reportsDomain, collection: coll.displayName, columns: (coll.fields || []).map((f) => f.displayName || f.key) } : { error: `make a "${cfg.reportsCollection}" collection on ${cfg.reportsDomain}` };
  } catch (e) { out.reports = { error: e.message }; }
  res.set("Cache-Control", "no-store").json(out);
});

module.exports = router;
module.exports.sendEmail = sendEmail;
module.exports.websiteRequest = websiteRequest;
