// routes/additem.js — store owners add items to the All Products pages (public/add-item.html)
//
// POST /api/add-item/login    { cat, code }            -> { token, store, counts, limits, categories }
// GET  /api/add-item/lookup?barcode=  (x-token header)  -> an existing listing with that barcode, to copy details from
// POST /api/add-item/photo    (image body, x-token)     -> { image }  (uploaded to that site's Wix Media)
// POST /api/add-item/save     { token, title, ... }     -> { ok, id }
// GET  /api/add-item/debug                              -> which columns were found on each site (no data shown)
//
// Each store gets a code in its FeaturedStores row (column "Store Code"). Typing that code
// picks the store — no Wix accounts needed. Settings: config/additem.json.

const express = require("express");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");

const router = express.Router();
const CONFIG_DIR = path.join(__dirname, "..", "config");
const WIX = "https://www.wixapis.com";

const norm = (s) => String(s || "").toLowerCase().replace(/[^a-z0-9]/g, "");
const bareDomain = (d) => String(d || "").toLowerCase().replace(/^https?:\/\//, "").replace(/^www\./, "").replace(/\/.*$/, "");
function readJson(file) { try { return JSON.parse(fs.readFileSync(path.join(CONFIG_DIR, file), "utf8")); } catch (e) { return null; } }
const CFG = () => readJson("additem.json") || { sites: {} };

// ---------- Wix connection ----------
function creds(domain) {
  const want = bareDomain(domain);
  const cfg = readJson("sites.json");
  const list = cfg ? (Array.isArray(cfg) ? cfg : cfg.sites || []) : [];
  const m = list.find((s) => bareDomain(s.domain) === want);
  if (!m) throw new Error(`no site ${want} in config/sites.json`);
  const c = { apiKey: process.env.WIX_API_KEY_SERVER || process.env[m.apiKeyEnv], accountId: process.env[m.accountIdEnv], siteId: process.env[m.siteIdEnv] };
  if (!c.apiKey || !c.accountId || !c.siteId) throw new Error(`Render env vars for ${want} are not set`);
  return c;
}
function hdr(c, extra) {
  return Object.assign({ Authorization: c.apiKey, "wix-account-id": c.accountId, "wix-site-id": c.siteId }, extra || {});
}
async function wix(c, method, url, body) {
  const res = await fetch(WIX + url, { method, headers: hdr(c, { "Content-Type": "application/json" }), body: body ? JSON.stringify(body) : undefined });
  const text = await res.text();
  if (!res.ok) throw new Error(`${res.status} ${text.slice(0, 300)}`);
  return text ? JSON.parse(text) : {};
}
const collCache = new Map();
async function collection(c, domain, name) {
  const k = domain + "|" + name;
  const hit = collCache.get(k);
  if (hit && hit.at > Date.now() - 10 * 60 * 1000) return hit.coll;
  const list = (await wix(c, "GET", "/wix-data/v2/collections?paging.limit=200")).collections || [];
  const n = norm(name);
  const coll = list.find((x) => norm(x.displayName) === n) || list.find((x) => norm(x.id) === n);
  if (!coll) throw new Error(`collection "${name}" not found on ${domain}`);
  collCache.set(k, { at: Date.now(), coll });
  return coll;
}
function fieldKey(coll, names) {
  const fields = coll.fields || [];
  for (const w of names) {
    const f = fields.find((x) => norm(x.displayName) === norm(w) || norm(x.key) === norm(w));
    if (f) return f.key;
  }
  return null;
}
async function queryAll(c, id, filter) {
  const out = [];
  for (let offset = 0; offset < 3000; offset += 100) {
    const q = { paging: { limit: 100, offset } };
    if (filter) q.filter = filter;
    const r = await wix(c, "POST", "/wix-data/v2/items/query", { dataCollectionId: id, query: q });
    const page = (r.dataItems || []).map((d) => Object.assign({}, d.data || {}, { _id: (d.data && d.data._id) || d.id }));
    out.push(...page);
    if (page.length < 100) break;
  }
  return out;
}
const refId = (v) => (v && typeof v === "object" ? v._id || v.id : v || "");

// columns each collection may use (first match wins)
const ITEM_FIELDS = {
  title: ["title", "name", "itemname"], description: ["description", "about", "details"], price: ["price"],
  barcode: ["barcode", "itemid", "upc", "sku", "itemcode"], image: ["image", "mainimage", "photo", "picture"],
  gallery: ["gallery", "photos", "mediagallery", "pictures"], store: ["store"], subcategory: ["subcategory", "subcategories"],
  category: ["category"],
};
function itemMap(coll) { const m = {}; for (const [k, v] of Object.entries(ITEM_FIELDS)) m[k] = fieldKey(coll, v); if (!m.title) m.title = "title"; return m; }

// ---------- sign-in token (store code -> signed token, good for 12 hours) ----------
const SECRET = process.env.ADD_ITEM_SECRET || crypto.createHash("sha256").update("lokaal-additem|" + (process.env.WIX_API_KEY_SERVER || "dev")).digest("hex");
function makeToken(p) {
  const body = Buffer.from(JSON.stringify(Object.assign({ exp: Date.now() + 12 * 3600 * 1000 }, p))).toString("base64url");
  return body + "." + crypto.createHmac("sha256", SECRET).update(body).digest("base64url");
}
function readToken(t) {
  const [body, sig] = String(t || "").split(".");
  if (!body || !sig) return null;
  const good = crypto.createHmac("sha256", SECRET).update(body).digest("base64url");
  if (sig.length !== good.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(good))) return null;
  const p = JSON.parse(Buffer.from(body, "base64url").toString());
  return p.exp > Date.now() ? p : null;
}
function auth(req) {
  const p = readToken(req.get("x-token") || (req.body && req.body.token));
  if (!p) { const e = new Error("Your sign-in ran out. Please enter your store code again."); e.status = 401; throw e; }
  const site = CFG().sites[p.cat];
  if (!site) { const e = new Error("unknown category"); e.status = 400; throw e; }
  return { p, site, c: creds(site.domain) };
}

// simple guard against guessing codes: 10 tries per 10 minutes per address
const tries = new Map();
function tooMany(ip) {
  const now = Date.now(), list = (tries.get(ip) || []).filter((t) => t > now - 10 * 60 * 1000);
  list.push(now); tries.set(ip, list);
  return list.length > 10;
}

const hitsOf = new Map();
function tooManyOf(kind, ip, max, minutes) {
  const k = kind + "|" + ip, now = Date.now(), list = (hitsOf.get(k) || []).filter((t) => t > now - minutes * 60000);
  list.push(now); hitsOf.set(k, list);
  return list.length > max;
}

// ---------- categories + store usage ----------
async function categoryTree(c, domain) {
  const coll = await collection(c, domain, CFG().subcategoriesCollection || "Subcategories");
  const rows = await queryAll(c, coll.id);
  return rows.map((r) => ({ id: r._id, title: String(r.title || "").trim(), parent: refId(r.parent), list: String(r.list || "").trim(),
    category: String(r.category || r.storeCategory || "").trim(),
    order: Number.isFinite(Number(r.order)) && r.order !== null && r.order !== "" ? Number(r.order) : null })).filter((r) => r.title);
}
// Two store categories can share one site (Shopping & Gifts and Groceries & Meat Markets on Home1).
// A main category row's "Category" column says which one it belongs to; blank = the first one set up on that site.
const normCat = (x) => String(x || "").toLowerCase().replace(/&/g, "and").replace(/[^a-z0-9]/g, "");
function siteKeyOfCategory(catName, domain) {
  const keys = Object.keys(CFG().sites || {}).filter((k) => bareDomain(CFG().sites[k].domain) === bareDomain(domain));
  return keys.find((k) => normCat(CFG().sites[k].category) === normCat(catName)) || keys[0];
}
function treeFor(tree, siteKey) {
  const site = CFG().sites[siteKey];
  const byId = Object.fromEntries(tree.map((r) => [r.id, r]));
  return tree.filter((r) => { const top = topOf(r.id, byId) || r; return siteKeyOfCategory(top.category, site.domain) === siteKey; });
}
function topOf(rowId, byId) {
  let r = byId[rowId], guard = 0;
  while (r && r.parent && byId[r.parent] && guard++ < 10) r = byId[r.parent];
  return r;
}
async function storeUsage(c, site, storeId, tree) {
  const coll = await collection(c, site.domain, site.itemsCollection);
  const m = itemMap(coll);
  let items = [];
  if (m.store) items = await queryAll(c, coll.id, { [m.store]: { $eq: storeId } });
  const byId = Object.fromEntries(tree.map((r) => [r.id, r]));
  const perMain = {};
  for (const it of items) {
    const top = m.subcategory ? topOf(refId(it[m.subcategory]), byId) : null;
    const key = top ? top.title : "Other";
    perMain[key] = (perMain[key] || 0) + 1;
  }
  return { total: items.length, perMain, items, map: m, coll };
}
function limitsFor(store) {
  const cfg = CFG();
  return {
    categories: Number(store.categoryLimit) > 0 ? Number(store.categoryLimit) : cfg.freeCategories || 5,
    itemsPerCategory: Number(store.itemsPerCategory) > 0 ? Number(store.itemsPerCategory) : cfg.freeItemsPerCategory || 5,
  };
}

// ---------- routes ----------
router.use(express.json({ limit: "200kb" }));

router.post("/login", async (req, res) => {
  try {
    const cfg = CFG();
    const site = cfg.sites[req.body.cat];
    const code = String(req.body.code || "").trim();
    if (!site) return res.status(400).json({ error: "Pick a category first." });
    if (!code) return res.status(400).json({ error: "Enter your store code." });
    if (tooMany(req.ip)) return res.status(429).json({ error: "Too many tries. Wait 10 minutes and try again." });
    const c = creds(site.domain);
    const scoll = await collection(c, site.domain, cfg.storesCollection || "FeaturedStores");
    const codeKey = fieldKey(scoll, [cfg.storeCodeColumn || "Store Code", "storeCode", "code"]);
    if (!codeKey) return res.status(500).json({ error: `Add a "${cfg.storeCodeColumn || "Store Code"}" column to ${scoll.displayName || "FeaturedStores"} on ${site.domain}.` });
    const stores = await queryAll(c, scoll.id);
    const store = stores.find((s) => s[codeKey] != null && String(s[codeKey]).trim().toLowerCase() === code.toLowerCase());
    if (!store) return res.status(403).json({ error: "That code doesn't match a store. Check it and try again." });
    const tree = await categoryTree(c, site.domain);
    const use = await storeUsage(c, site, store._id, tree);
    res.json({
      token: makeToken({ cat: req.body.cat, store: store._id }),
      store: { id: store._id, name: store.title || "Your store", city: store.city || "" },
      category: site.category, plansLink: site.plansLink || "",
      limits: limitsFor(store), counts: { total: use.total, perMain: use.perMain },
      categories: treeFor(tree, req.body.cat), maxPhotos: cfg.maxPhotos || 5,
    });
  } catch (e) { console.error("[add-item] login", e.message); res.status(500).json({ error: "Couldn't check the code right now. Try again in a minute." }); }
});

// an existing listing (any store) with this barcode, so details can be copied
router.get("/lookup", async (req, res) => {
  try {
    const { site, c } = auth(req);
    const code = String(req.query.barcode || "").trim();
    if (!code) return res.json({ found: false });
    const coll = await collection(c, site.domain, site.itemsCollection);
    const m = itemMap(coll);
    if (!m.barcode) return res.json({ found: false });
    const r = await wix(c, "POST", "/wix-data/v2/items/query", { dataCollectionId: coll.id, query: { filter: { [m.barcode]: { $eq: code } }, paging: { limit: 1 } } });
    const it = r.dataItems && r.dataItems[0] && r.dataItems[0].data;
    if (!it) return res.json({ found: false });
    const gal = m.gallery && Array.isArray(it[m.gallery]) ? it[m.gallery].map((g) => g.src || g).filter(Boolean) : [];
    const img = m.image ? it[m.image] : "";
    res.json({ found: true, title: it[m.title] || "", description: m.description ? it[m.description] || "" : "",
      subcategory: m.subcategory ? refId(it[m.subcategory]) : "", photos: (gal.length ? gal : [img]).filter(Boolean).slice(0, 5) });
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

// one photo -> the site's Wix Media; returns the value for an Image column
router.post("/photo", express.raw({ type: ["image/*", "application/octet-stream"], limit: "8mb" }), async (req, res) => {
  try {
    // signed in with a store code, or signing up a new store (?cat=, limited per address)
    let c;
    if (req.get("x-token")) c = auth(req).c;
    else {
      const site = CFG().sites[req.query.cat];
      if (!site) return res.status(400).json({ error: "Pick a category first." });
      if (tooManyOf("signup-photo", req.ip, 10, 60)) return res.status(429).json({ error: "Too many pictures for now. Try again later." });
      c = creds(site.domain);
    }
    if (!req.body || !req.body.length) return res.status(400).json({ error: "No picture received." });
    const mime = /^image\//.test(req.get("content-type") || "") ? req.get("content-type") : "image/jpeg";
    const fileName = "item-" + Date.now() + "-" + crypto.randomBytes(3).toString("hex") + (mime === "image/png" ? ".png" : ".jpg");
    const up = await wix(c, "POST", "/site-media/v1/files/generate-upload-url", { mimeType: mime, fileName });
    const put = await fetch(up.uploadUrl + (up.uploadUrl.includes("?") ? "&" : "?") + "filename=" + encodeURIComponent(fileName), {
      method: "PUT", headers: { "Content-Type": mime }, body: req.body,
    });
    const text = await put.text();
    if (!put.ok) throw new Error(`upload ${put.status} ${text.slice(0, 200)}`);
    const file = (JSON.parse(text).file) || {};
    const im = (file.media && file.media.image && file.media.image.image) || {};
    const id = im.id || file.id;
    const image = id ? `wix:image://v1/${id}/${fileName}#originWidth=${im.width || 1200}&originHeight=${im.height || 1200}` : file.url;
    res.json({ image, preview: file.url || (id ? `https://static.wixstatic.com/media/${id}` : "") });
  } catch (e) { console.error("[add-item] photo", e.message); res.status(e.status || 500).json({ error: e.status ? e.message : "The picture didn't upload. Try again." }); }
});

router.post("/save", async (req, res) => {
  try {
    const { p, site, c } = auth(req);
    const b = req.body || {};
    const title = String(b.title || "").trim().slice(0, 120);
    if (!title) return res.status(400).json({ error: "Give the item a name." });
    const photos = (Array.isArray(b.photos) ? b.photos : []).filter((x) => typeof x === "string" && /^(wix:image:\/\/|https:\/\/)/.test(x)).slice(0, CFG().maxPhotos || 5);
    if (!photos.length) return res.status(400).json({ error: "Add at least one picture." });

    // limits: free = 5 main categories, 5 items in each (more if the store bought a plan)
    const cfg = CFG();
    const scoll = await collection(c, site.domain, cfg.storesCollection || "FeaturedStores");
    const sr = await wix(c, "GET", `/wix-data/v2/items/${encodeURIComponent(p.store)}?dataCollectionId=${encodeURIComponent(scoll.id)}`);
    const store = (sr.dataItem && sr.dataItem.data) || {};
    const tree = await categoryTree(c, site.domain);
    const byId = Object.fromEntries(tree.map((r) => [r.id, r]));
    const sub = treeFor(tree, p.cat).find((r) => r.id === String(b.subcategory || ""));
    if (!sub) return res.status(400).json({ error: "Pick a category for the item." });
    const main = topOf(sub.id, byId).title;
    const use = await storeUsage(c, site, p.store, tree);
    const lim = limitsFor(store);
    const mains = Object.keys(use.perMain);
    if (!mains.includes(main) && mains.length >= lim.categories)
      return res.status(402).json({ error: `Your store already uses ${lim.categories} categories (${mains.join(", ")}). Get more categories with a plan: 10 categories for $10/mo, 20 for $19/mo or 40 for $29/mo (launch prices).`, plans: true });
    if ((use.perMain[main] || 0) >= lim.itemsPerCategory)
      return res.status(409).json({ error: `${main} already has ${lim.itemsPerCategory} items, the most one category can show. Remove one in the CMS to swap it, or pick a different category.` });

    const m = use.map;
    if (b.barcode && m.barcode && use.items.some((it) => String(it[m.barcode] || "") === String(b.barcode)))
      return res.status(409).json({ error: "This barcode is already listed for your store." });

    const data = { [m.title]: title };
    if (m.description) data[m.description] = String(b.description || "").slice(0, 3000);
    if (m.price && b.price) data[m.price] = String(b.price).slice(0, 30);
    if (m.barcode && b.barcode) data[m.barcode] = String(b.barcode).slice(0, 60);
    if (m.image) data[m.image] = photos[0];
    if (m.gallery) data[m.gallery] = photos.map((src) => ({ type: "image", src, title }));
    if (m.store) data[m.store] = p.store;
    if (m.subcategory) data[m.subcategory] = sub.id;
    if (m.category) data[m.category] = site.category;
    const out = await wix(c, "POST", "/wix-data/v2/items", { dataCollectionId: use.coll.id, dataItem: { data } });
    const missing = Object.keys(ITEM_FIELDS).filter((k) => !m[k] && ["barcode", "gallery"].includes(k));
    res.json({ ok: true, id: out.dataItem && out.dataItem.id, note: missing.length ? `Not saved (no column yet): ${missing.join(", ")}` : "" });
  } catch (e) { console.error("[add-item] save", e.message); res.status(e.status || 500).json({ error: e.status ? e.message : "Saving didn't work. Try again." }); }
});

// ---------- new store sign-up: gets a store code right away; the store shows to customers 24 hours later ----------
// FeaturedStores needs a "Goes Live" (Date and Time) column. Tick "Active" to approve early; untick it to keep a store hidden.
const digitsOnly = (p) => String(p || "").replace(/\D/g, "").replace(/^1(?=\d{10}$)/, "");
const townKey = (c) => String(c || "").replace(/[,\s]+(tx|texas)\.?$/i, "").trim().toLowerCase();
async function geocode(address, city) {
  try {
    const q = [address, city, "TX"].filter(Boolean).join(", ");
    const r = await fetch("https://nominatim.openstreetmap.org/search?format=json&limit=1&countrycodes=us&q=" + encodeURIComponent(q),
      { headers: { "User-Agent": "LokaalApp/1.0 (lokaalapp@gmail.com)" } });
    const j = await r.json();
    if (j && j[0]) return { lat: Number(j[0].lat), lng: Number(j[0].lon) };
  } catch (e) {}
  return null;
}
router.post("/signup", async (req, res) => {
  try {
    if (tooManyOf("signup", req.ip, 3, 60)) return res.status(429).json({ error: "Too many sign-ups from this phone. Try again later." });
    const cfg = CFG(), b = req.body || {};
    const site = cfg.sites[b.cat];
    if (!site) return res.status(400).json({ error: "Pick a category first." });
    const name = String(b.name || "").trim().slice(0, 100);
    const phone = digitsOnly(b.phone);
    const city = String(b.city || "").trim(), address = String(b.address || "").trim().slice(0, 200);
    if (!name) return res.status(400).json({ error: "Enter your store's name." });
    if (phone.length !== 10) return res.status(400).json({ error: "Enter a 10-digit phone number." });
    if (!address) return res.status(400).json({ error: "Enter your store's street address." });
    if (!city) return res.status(400).json({ error: "Pick your town." });

    const c = creds(site.domain);
    const scoll = await collection(c, site.domain, cfg.storesCollection || "FeaturedStores");
    // the Stores map settings for this site (config/sites.json), so the new store uses the same columns
    const all = readJson("sites.json"); const list = all ? (Array.isArray(all) ? all : all.sites || []) : [];
    const ms = list.find((s) => bareDomain(s.domain) === bareDomain(site.domain) && (!s.collectionId || s.collectionId === scoll.id)) || {};
    const mf = Object.assign({ name: "title", lat: "lat", lng: "lng", address: "address", phone: "phone", websiteUrl: "website", photos: "image", category: "category", hours: "hours" }, ms.fields || {});
    const fieldOf = (k, names) => (scoll.fields || []).find((x) => x.key === mf[k]) || (names && (scoll.fields || []).find((x) => names.some((n) => norm(x.displayName) === norm(n) || norm(x.key) === norm(n))));
    const codeKey = fieldKey(scoll, [cfg.storeCodeColumn || "Store Code", "storeCode", "code"]);
    const liveKey = fieldKey(scoll, ["Goes Live", "goesLive", "live date"]);
    if (!codeKey || !liveKey) return res.status(500).json({ error: "Store sign-up isn't set up yet. Please contact Lokaal." });

    const stores = await queryAll(c, scoll.id);
    const phoneF = fieldOf("phone", ["phone"]);
    if (phoneF && stores.some((s) => digitsOnly(s[phoneF.key]) === phone))
      return res.status(409).json({ error: "A store with this phone number is already signed up. Contact Lokaal for your store code." });

    // a code no other store on this site has
    const used = new Set(stores.map((s) => String(s[codeKey] || "")));
    let code; do { code = String(crypto.randomInt(100000, 1000000)); } while (used.has(code));

    // map spot: the address, or the middle of the town if the address isn't found
    let spot = await geocode(address, city);
    const latF = fieldOf("lat", ["lat", "latitude"]), lngF = fieldOf("lng", ["lng", "longitude"]);
    if (!spot && latF && lngF) {
      const cityF = fieldOf("city", ["city"]);
      const near = stores.filter((s) => cityF && townKey(s[cityF.key]) === townKey(city) && Number(s[latF.key]) && Number(s[lngF.key]));
      if (near.length) spot = { lat: near.reduce((a, s) => a + Number(s[latF.key]), 0) / near.length, lng: near.reduce((a, s) => a + Number(s[lngF.key]), 0) / near.length };
    }

    const live = new Date(Date.now() + 24 * 3600 * 1000);
    const data = {};
    const put = (f, v) => { if (f && v !== undefined && v !== null && v !== "") data[f.key] = v; };
    put(fieldOf("name", ["title", "name"]), name);
    put(phoneF, `(${phone.slice(0, 3)}) ${phone.slice(3, 6)}-${phone.slice(6)}`);
    const addrF = fieldOf("address", ["address"]);
    if (addrF) data[addrF.key] = String(addrF.type || "").toUpperCase() === "ADDRESS"
      ? Object.assign({ formatted: `${address}, ${city}, TX`, city, subdivision: "TX", country: "US" }, spot ? { location: { latitude: spot.lat, longitude: spot.lng } } : {})
      : `${address}, ${city}, TX`;
    if (spot) { put(latF, spot.lat); put(lngF, spot.lng); }
    put(fieldOf("city", ["city", "town"]), city);
    put(fieldOf("region", ["region"]), String(b.region || "").trim());
    put(fieldOf("category", ["category"]), site.category);
    put(fieldOf("hours", ["hours"]), String(b.hours || "").trim().slice(0, 200));
    put(fieldOf("websiteUrl", ["website"]), String(b.website || "").trim().slice(0, 200));
    if (typeof b.photo === "string" && /^(wix:image:\/\/|https:\/\/)/.test(b.photo)) put(fieldOf("photos", ["image", "photo"]), b.photo);
    put((scoll.fields || []).find((x) => ["ownername", "owner", "contactname"].includes(norm(x.displayName))), String(b.owner || "").trim().slice(0, 80));
    put((scoll.fields || []).find((x) => ["email", "emailaddress"].includes(norm(x.displayName))), String(b.email || "").trim().slice(0, 120));
    data[codeKey] = code;
    data[liveKey] = { $date: live.toISOString() };

    const out = await wix(c, "POST", "/wix-data/v2/items", { dataCollectionId: scoll.id, dataItem: { data } });
    const tools = require("./cardtools");
    const when = live.toLocaleString("en-US", { timeZone: "America/Chicago", weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
    tools.sendEmail(`New store sign-up: ${name} (${city})`, [`A new store signed up on ${site.category}.`, "", `Store: ${name}`, `Phone: ${data[phoneF && phoneF.key] || phone}`,
      `Address: ${address}, ${city}`, b.owner ? `Owner: ${b.owner}` : "", b.email ? `Email: ${b.email}` : "", `Goes live: ${when}`, spot ? "" : "Map spot: NOT FOUND — add lat/lng",
      "", "To approve early tick Active; to keep it hidden untick Active (FeaturedStores on " + site.domain + ")."].filter((x) => x !== "").join("\n"))
      .catch((e) => console.error("[add-item] signup email", e.message));
    if (b.wantsWebsite === true) tools.websiteRequest({ name, phone: data[phoneF && phoneF.key] || phone, city, region: String(b.region || ""), category: site.category + " (store)", trade: "", cardId: "" })
      .catch((e) => console.error("[add-item] website request", e.message));
    res.json({ ok: true, code, store: name, goesLive: when, id: out.dataItem && out.dataItem.id });
  } catch (e) { console.error("[add-item] signup", e.message); res.status(500).json({ error: "Sign-up didn't work. Try again in a minute." }); }
});

router.get("/debug", async (req, res) => {
  const cfg = CFG(), out = {};
  for (const [key, site] of Object.entries(cfg.sites)) {
    const d = (out[key] = { domain: site.domain });
    try {
      const c = creds(site.domain);
      const s = await collection(c, site.domain, cfg.storesCollection || "FeaturedStores");
      d.storeCodeColumn = fieldKey(s, [cfg.storeCodeColumn || "Store Code", "storeCode", "code"]) || "MISSING — add a Store Code column";
      d.goesLiveColumn = fieldKey(s, ["Goes Live", "goesLive"]) || "MISSING — add a Goes Live (Date and Time) column";
      d.activeColumn = fieldKey(s, ["Active", "approved"]) || "none (optional)";
      const i = await collection(c, site.domain, site.itemsCollection);
      d.itemsCollection = i.displayName || i.id;
      d.itemColumns = itemMap(i);
    } catch (e) { d.error = e.message; }
  }
  res.set("Cache-Control", "no-store").json(out);
});

module.exports = router;
module.exports.helpers = { CFG, creds, collection, fieldKey, queryAll, itemMap, categoryTree, topOf, refId, limitsFor, siteKeyOfCategory };
