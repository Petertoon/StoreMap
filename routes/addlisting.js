// routes/addlisting.js — dealers and agents add listings to Vehicles, Equipment and Properties (public/add-listing.html)
//
// POST /api/add-listing/signup  { type, name, phone, ... }   -> { code, goesLive }   (new dealer gets a code right away)
// POST /api/add-listing/login   { code }                     -> { token, dealer, sections, spots, used, listings }
// GET  /api/add-listing/fields?sec=   (x-token)              -> the columns of that section's collection to fill in
// POST /api/add-listing/photo   (image body, x-token)        -> { image }
// POST /api/add-listing/save    { token, sec, title, ... }   -> { ok, id }
// POST /api/add-listing/remove  { token, sec, id }           -> { ok }   (sold — frees the spot)
// POST /api/add-listing/regions { token, regions:[…] }       -> saves the extra regions a dealer picked (plans with 2-3 regions)
// GET  /api/add-listing/setup                                -> creates the Dealers collection on Home1 if it's missing
// GET  /api/add-listing/debug                                -> which columns were found (no data shown)
//
// Dealers live in the "Dealers" collection on lokaalhome1.com (the register). Each dealer row has a
// Dealer Code, a Type (Vehicles / Equipment / Properties) and Spots (empty = 1 free listing).
// Every listing the tool adds gets the dealer's row ID in a "Dealer ID" text column, so the
// Vehicles / Equipment / Properties pages can hide a dealer's listings during the 24-hour review
// and show only as many as their plan allows (see dealerRules at the bottom).
// Plans: routes/subscriptions.js reads Pricing Plans orders every few minutes. A plan named like
// "Vehicle Dealer, Lot (15 Spots)" or "… (15 Spots, 2 Regions)" with the Dealer Code typed at checkout
// sets that dealer's Spots / Regions / Plan (applyDealerPlans below). When the order ends they go back.
// Spots you type by hand (with Plan left empty) are never changed by this.
// Settings: config/addlisting.json. The sections and collections come from the *-sites.json files.

const express = require("express");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const { creds, collection } = require("./additem").helpers;

const router = express.Router();
const CONFIG_DIR = path.join(__dirname, "..", "config");
const WIX = "https://www.wixapis.com";

const norm = (s) => String(s || "").toLowerCase().replace(/[^a-z0-9]/g, "");
const bareDomain = (d) => String(d || "").toLowerCase().replace(/^https?:\/\//, "").replace(/^www\./, "").replace(/\/.*$/, "");
function readJson(file) { try { return JSON.parse(fs.readFileSync(path.join(CONFIG_DIR, file), "utf8")); } catch (e) { return null; } }
const CFG = () => readJson("addlisting.json") || { types: {} };
const httpErr = (status, message, extra) => Object.assign(new Error(message), { status }, extra || {});

async function wix(c, method, url, body) {
  const res = await fetch(WIX + url, {
    method, headers: { "Content-Type": "application/json", Authorization: c.apiKey, "wix-account-id": c.accountId, "wix-site-id": c.siteId },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${res.status} ${text.slice(0, 300)}`);
  return text ? JSON.parse(text) : {};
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
// first column whose name or key matches one of the names (optionally only of certain types)
function fieldOf(coll, names, types) {
  const fields = (coll && coll.fields) || [];
  for (const w of names) {
    const f = fields.find((x) => (norm(x.displayName) === norm(w) || norm(x.key) === norm(w)) && (!types || types.includes(String(x.type || "").toUpperCase())));
    if (f) return f;
  }
  return null;
}

// ---------- types and sections ----------
function typeOf(key) {
  const t = CFG().types[key];
  if (!t) return null;
  const sites = readJson(t.sitesFile) || {};
  const sections = (sites.sections || []).map((s) => {
    const src = (s.sources || [])[0] || {};
    return { key: s.key, label: s.label, domain: src.domain, collectionName: src.collectionName };
  }).filter((s) => s.domain && s.collectionName);
  return Object.assign({ key, regions: sites.regions || {}, sections }, t);
}
function typeByLabel(label) {
  const n = norm(label);
  return Object.keys(CFG().types).find((k) => norm(k) === n || norm(CFG().types[k].label) === n) || "";
}

// ---------- Dealers collection (Home1) ----------
const D = {
  name: ["Business Name", "title", "name"], code: ["Dealer Code", "dealerCode", "code"], type: ["Type", "dealerType"],
  phone: ["Phone", "phoneNumber"], email: ["Email"], contact: ["Contact Name", "contact", "ownerName"],
  address: ["Address"], city: ["City", "Town"], region: ["Region"], website: ["Website"],
  spots: ["Spots", "listingSpots"], active: ["Active", "approved"], goesLive: ["Goes Live", "goesLive"],
  regions: ["Regions", "paidRegions"], extraRegions: ["Extra Regions", "extraRegions"], plan: ["Plan", "planName"], planUntil: ["Plan Until", "planUntil"],
};
async function dealersColl() {
  const cfg = CFG();
  const c = creds(cfg.dealersDomain || "lokaalhome1.com");
  const coll = await collection(c, cfg.dealersDomain || "lokaalhome1.com", cfg.dealersCollection || "Dealers");
  const k = {}; for (const [role, names] of Object.entries(D)) { const f = fieldOf(coll, names); k[role] = f ? f.key : null; }
  if (!k.name) k.name = "title";
  return { c, coll, k };
}
function dateMs(v) { if (!v) return null; const t = Date.parse(typeof v === "object" ? v.$date || "" : v); return isFinite(t) ? t : null; }
function isLive(row, k) {
  if (k.active && row[k.active] === true) return true;
  if (k.active && row[k.active] === false) return false;
  const t = k.goesLive ? dateMs(row[k.goesLive]) : null;
  return t !== null && t <= Date.now();
}
const spotsOf = (row, k) => (k.spots && Number(row[k.spots]) > 0 ? Number(row[k.spots]) : CFG().freeSpots || 1);
const regionsOf = (row, k) => (k.regions && Number(row[k.regions]) > 1 ? Math.min(10, Number(row[k.regions])) : 1);
// the extra regions a dealer picked, no more than their plan allows (their home region is always included)
function extraRegionsOf(row, k) {
  const home = String((k.region && row[k.region]) || "").trim().toLowerCase();
  const list = String((k.extraRegions && row[k.extraRegions]) || "").split(/\s*[,;\n]\s*/).map((x) => x.trim()).filter(Boolean)
    .filter((x, i, a) => x.toLowerCase() !== home && a.findIndex((y) => y.toLowerCase() === x.toLowerCase()) === i);
  return list.slice(0, regionsOf(row, k) - 1);
}

// ---------- listing columns ----------
const ROLE = {
  title: ["title", "name", "vehiclename", "equipmentname", "propertyname"],
  price: ["price", "askingprice", "rentalprice", "rent", "rate", "nightlyrate", "price1"],
  desc: ["description", "shortdescription", "details"],
  image: ["image", "mainimage", "photo"],
  gallery: ["gallery", "mediagallery", "photos", "images"],
  city: ["city", "nameofcity", "town", "location"],
  region: ["region"],
  address: ["maplocation", "address", "propertyaddress"],
  lat: ["lat", "latitude"], lng: ["lng", "long", "longitude", "lon"],
  seller: ["sellername", "agentname", "rentalname", "seller", "company", "agent", "realtor", "owner", "contactname"],
  phone: ["sellerphone", "agentphone", "phone", "phonenumber"],
  email: ["selleremail", "agentemail", "email"],
  dealer: ["dealerid"],
};
const NEVER = /^(featured|featureduntil|order|listingcode|page|slug|seo|ad[a-z]*|dealerid)$/;
function listingMap(coll) {
  const m = {};
  m.title = (fieldOf(coll, ROLE.title, ["TEXT"]) || { key: "title" }).key;
  for (const r of ["price", "seller", "phone", "email", "region"]) m[r] = (fieldOf(coll, ROLE[r], ["TEXT", "NUMBER"]) || {}).key;
  const desc = fieldOf(coll, ROLE.desc, ["TEXT", "RICH_TEXT"]); m.desc = desc && desc.key; m.descRich = !!(desc && desc.type === "RICH_TEXT");
  m.image = (fieldOf(coll, ROLE.image, ["IMAGE"]) || {}).key;
  m.gallery = (fieldOf(coll, ROLE.gallery, ["MEDIA_GALLERY"]) || {}).key;
  m.city = (fieldOf(coll, ROLE.city, ["TEXT"]) || {}).key;
  const addr = fieldOf(coll, ROLE.address); m.address = addr && addr.key; m.addressObj = !!(addr && String(addr.type).toUpperCase() === "ADDRESS");
  m.lat = (fieldOf(coll, ROLE.lat, ["NUMBER", "TEXT"]) || {}).key; m.lng = (fieldOf(coll, ROLE.lng, ["NUMBER", "TEXT"]) || {}).key;
  m.dealer = (fieldOf(coll, ROLE.dealer, ["TEXT"]) || {}).key;
  return m;
}
// the other columns the dealer can fill in (Year, Make, Mileage, Bedrooms…), in the collection's order
function extraFields(coll, m) {
  const used = new Set(Object.values(m).filter((v) => typeof v === "string"));
  return ((coll && coll.fields) || []).filter((f) => {
    const t = String(f.type || "").toUpperCase(), k = String(f.key || "");
    if (!["TEXT", "NUMBER", "BOOLEAN", "URL"].includes(t)) return false;
    if (used.has(k) || k.startsWith("_") || k.startsWith("link-") || /alt.?text/i.test(f.displayName || "")) return false;
    return !NEVER.test(norm(f.displayName)) && !NEVER.test(norm(k));
  }).map((f) => ({ key: f.key, label: f.displayName || f.key, type: String(f.type).toUpperCase() }));
}
function sectionOf(type, secKey) {
  const s = type.sections.find((x) => x.key === secKey);
  if (!s) throw httpErr(400, "Pick where the listing goes.");
  return s;
}
async function sectionColl(sec) {
  const c = creds(sec.domain);
  const coll = await collection(c, sec.domain, sec.collectionName);
  return { c, coll, m: listingMap(coll) };
}

// ---------- sign-in token ----------
const SECRET = process.env.ADD_ITEM_SECRET || crypto.createHash("sha256").update("lokaal-addlisting|" + (process.env.WIX_API_KEY_SERVER || "dev")).digest("hex");
function makeToken(p) {
  const body = Buffer.from(JSON.stringify(Object.assign({ exp: Date.now() + 12 * 3600 * 1000, k: "listing" }, p))).toString("base64url");
  return body + "." + crypto.createHmac("sha256", SECRET).update(body).digest("base64url");
}
function auth(req) {
  const t = req.get("x-token") || (req.body && req.body.token);
  const [body, sig] = String(t || "").split(".");
  let p = null;
  if (body && sig) {
    const good = crypto.createHmac("sha256", SECRET).update(body).digest("base64url");
    if (sig.length === good.length && crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(good))) {
      try { p = JSON.parse(Buffer.from(body, "base64url").toString()); } catch (e) {}
    }
  }
  if (!p || p.k !== "listing" || !(p.exp > Date.now())) throw httpErr(401, "Your sign-in ran out. Please enter your dealer code again.");
  const type = typeOf(p.type);
  if (!type) throw httpErr(400, "unknown type");
  return { p, type };
}
const hits = new Map();
function tooMany(kind, ip, max, minutes) {
  const k = kind + "|" + ip, now = Date.now(), list = (hits.get(k) || []).filter((t) => t > now - minutes * 60000);
  list.push(now); hits.set(k, list);
  return list.length > max;
}

// ---------- helpers ----------
const digitsOnly = (p) => String(p || "").replace(/\D/g, "").replace(/^1(?=\d{10}$)/, "");
const prettyPhone = (d) => (d.length === 10 ? `(${d.slice(0, 3)}) ${d.slice(3, 6)}-${d.slice(6)}` : d);
const clean = (v, n) => String(v == null ? "" : v).replace(/\s+/g, " ").trim().slice(0, n || 200);
function imgUrl(v) {
  if (!v) return "";
  if (typeof v === "object") v = v.src || v.url || "";
  const m = String(v).match(/^wix:image:\/\/v1\/([^/#]+)/);
  return m ? `https://static.wixstatic.com/media/${m[1]}` : String(v);
}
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
async function dealerListings(type, dealerId) {
  const out = [];
  for (const sec of type.sections) {
    try {
      const { c, coll, m } = await sectionColl(sec);
      if (!m.dealer) continue;
      const rows = await queryAll(c, coll.id, { [m.dealer]: { $eq: dealerId } });
      for (const r of rows) out.push({ id: r._id, sec: sec.key, secLabel: sec.label, title: clean(r[m.title], 120), price: clean(m.price ? r[m.price] : "", 30),
        image: imgUrl((m.image && r[m.image]) || (m.gallery && Array.isArray(r[m.gallery]) && r[m.gallery][0])), created: dateMs(r._createdDate) || 0 });
    } catch (e) { console.error("[add-listing] listings", sec.key, e.message); }
  }
  return out.sort((a, b) => a.created - b.created);
}
async function getDealer(id) {
  const { c, coll, k } = await dealersColl();
  const r = await wix(c, "GET", `/wix-data/v2/items/${encodeURIComponent(id)}?dataCollectionId=${encodeURIComponent(coll.id)}`);
  const row = (r.dataItem && r.dataItem.data) || null;
  if (!row) throw httpErr(401, "Your dealer account wasn't found. Contact Lokaal.");
  return { row, k };
}
function dealerOut(row, k) {
  const addr = k.address ? row[k.address] : "";
  return { id: row._id, name: clean(row[k.name], 100), phone: clean(k.phone && row[k.phone], 30), email: clean(k.email && row[k.email], 120),
    contact: clean(k.contact && row[k.contact], 80), city: clean(k.city && row[k.city], 60), region: clean(k.region && row[k.region], 60),
    address: clean(addr && typeof addr === "object" ? addr.formatted : addr, 200), website: clean(k.website && row[k.website], 200), live: isLive(row, k),
    plan: clean(k.plan && row[k.plan], 120), regions: regionsOf(row, k), extraRegions: extraRegionsOf(row, k),
    goesLive: k.goesLive && dateMs(row[k.goesLive]) ? new Date(dateMs(row[k.goesLive])).toLocaleString("en-US", { timeZone: "America/Chicago", weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }) : "" };
}

// ---------- routes ----------
router.use(express.json({ limit: "200kb" }));

router.get("/options", (req, res) => {
  const type = typeOf(req.query.type);
  if (!type) return res.status(400).json({ error: "Open this page from the Vehicles, Equipment or Properties screen." });
  res.json({ type: type.key, label: type.label, who: type.who, itemWord: type.itemWord, sections: type.sections.map(({ key, label }) => ({ key, label })),
    regions: type.regions, plansLink: type.plansLink || "", backPath: type.backPath || "/", freeSpots: CFG().freeSpots || 1, reviewHours: CFG().reviewHours || 24 });
});

router.post("/signup", async (req, res) => {
  try {
    if (tooMany("signup", req.ip, 3, 60)) return res.status(429).json({ error: "Too many sign-ups from this phone. Try again later." });
    const b = req.body || {};
    const type = typeOf(b.type);
    if (!type) return res.status(400).json({ error: "Open this page from the Vehicles, Equipment or Properties screen." });
    const name = clean(b.name, 100), phone = digitsOnly(b.phone), city = clean(b.city, 60), address = clean(b.address, 200);
    if (!name) return res.status(400).json({ error: type.who === "agent" ? "Enter your name or your agency's name." : "Enter your business name." });
    if (phone.length !== 10) return res.status(400).json({ error: "Enter a 10-digit phone number." });
    if (!city) return res.status(400).json({ error: "Pick your town." });

    const { c, coll, k } = await dealersColl();
    if (!k.code || !k.goesLive) return res.status(500).json({ error: "Dealer sign-up isn't set up yet. Please contact Lokaal." });
    const rows = await queryAll(c, coll.id);
    if (k.phone && rows.some((r) => digitsOnly(r[k.phone]) === phone && (!k.type || typeByLabel(r[k.type]) === type.key)))
      return res.status(409).json({ error: "This phone number is already signed up. Contact Lokaal for your code." });
    const used = new Set(rows.map((r) => String(r[k.code] || "")));
    let code; do { code = String(crypto.randomInt(100000, 1000000)); } while (used.has(code));

    const live = new Date(Date.now() + (CFG().reviewHours || 24) * 3600 * 1000);
    const data = { [k.name]: name, [k.code]: code, [k.goesLive]: { $date: live.toISOString() } };
    const put = (key, v) => { if (key && v) data[key] = v; };
    put(k.type, type.label); put(k.phone, prettyPhone(phone)); put(k.email, clean(b.email, 120)); put(k.contact, clean(b.contact, 80));
    put(k.address, address ? `${address}, ${city}, TX` : ""); put(k.city, city); put(k.region, clean(b.region, 60)); put(k.website, clean(b.website, 200));
    const out = await wix(c, "POST", "/wix-data/v2/items", { dataCollectionId: coll.id, dataItem: { data } });

    const when = live.toLocaleString("en-US", { timeZone: "America/Chicago", weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
    const tools = require("./cardtools");
    tools.sendEmail(`New ${type.label} ${type.who} sign-up: ${name} (${city})`, [`A new ${type.who} signed up for ${type.label}.`, "",
      `Name: ${name}`, `Phone: ${prettyPhone(phone)}`, b.contact ? `Contact: ${clean(b.contact, 80)}` : "", b.email ? `Email: ${clean(b.email, 120)}` : "",
      address ? `Address: ${address}, ${city}` : `Town: ${city}`, `Listings go live: ${when}`, "",
      `Free: ${CFG().freeSpots || 1} listing. When they buy a plan, type the number of spots (5, 15 or 30) in the Spots column.`,
      "To approve early tick Active; to keep them hidden untick Active (Dealers on " + (CFG().dealersDomain || "lokaalhome1.com") + ")."].filter((x) => x !== "").join("\n"))
      .catch((e) => console.error("[add-listing] signup email", e.message));
    if (b.wantsWebsite === true) tools.websiteRequest({ name, phone: prettyPhone(phone), city, region: clean(b.region, 60), category: type.label + " (" + type.who + ")", trade: "", cardId: "" })
      .catch((e) => console.error("[add-listing] website request", e.message));
    res.json({ ok: true, code, name, goesLive: when, id: out.dataItem && out.dataItem.id });
  } catch (e) { console.error("[add-listing] signup", e.message); res.status(500).json({ error: "Sign-up didn't work. Try again in a minute." }); }
});

router.post("/login", async (req, res) => {
  try {
    const code = clean((req.body || {}).code, 20);
    if (!code) return res.status(400).json({ error: "Enter your dealer code." });
    if (tooMany("login", req.ip, 10, 10)) return res.status(429).json({ error: "Too many tries. Wait 10 minutes and try again." });
    const { c, coll, k } = await dealersColl();
    if (!k.code) return res.status(500).json({ error: "Dealer sign-in isn't set up yet. Please contact Lokaal." });
    const rows = await queryAll(c, coll.id);
    const row = rows.find((r) => r[k.code] != null && String(r[k.code]).trim().toLowerCase() === code.toLowerCase());
    if (!row) return res.status(403).json({ error: "That code doesn't match a dealer. Check it and try again." });
    if (k.active && row[k.active] === false && dateMs(row[k.goesLive]) && dateMs(row[k.goesLive]) < Date.now() - 7 * 86400000)
      return res.status(403).json({ error: "This account is paused. Contact Lokaal." });
    const typeKey = (k.type && typeByLabel(row[k.type])) || typeByLabel((req.body || {}).type);
    const type = typeOf(typeKey);
    if (!type) return res.status(500).json({ error: "This code isn't set to Vehicles, Equipment or Properties yet. Contact Lokaal." });
    const listings = await dealerListings(type, row._id);
    res.json({ token: makeToken({ type: type.key, dealer: row._id }), dealer: dealerOut(row, k), type: type.key, label: type.label, who: type.who, itemWord: type.itemWord,
      sections: type.sections.map(({ key, label }) => ({ key, label })), regions: type.regions, plansLink: type.plansLink || "", backPath: type.backPath || "/",
      spots: spotsOf(row, k), freeSpots: CFG().freeSpots || 1, listings, maxPhotos: CFG().maxPhotos || 10 });
  } catch (e) { console.error("[add-listing] login", e.message); res.status(500).json({ error: "Couldn't check the code right now. Try again in a minute." }); }
});

router.get("/fields", async (req, res) => {
  try {
    const { type } = auth(req);
    const sec = sectionOf(type, req.query.sec);
    const { c, coll, m } = await sectionColl(sec);
    const fields = extraFields(coll, m);
    // a few typed-in values others used, as suggestions (New / Used, makes, property types…)
    try {
      const rows = await queryAll(c, coll.id);
      for (const f of fields) {
        if (f.type !== "TEXT") continue;
        const seen = {};
        for (const r of rows) { const v = clean(r[f.key], 40); if (v && !/placeholder/i.test(v)) seen[v] = (seen[v] || 0) + 1; }
        f.suggest = Object.keys(seen).sort((a, b) => seen[b] - seen[a]).slice(0, 15);
      }
    } catch (e) {}
    res.json({ fields, hasPrice: !!m.price, hasAddress: !!m.address, hasDealerColumn: !!m.dealer });
  } catch (e) { res.status(e.status || 500).json({ error: e.status ? e.message : "Couldn't load the form. Try again." }); }
});

router.post("/photo", express.raw({ type: ["image/*", "application/octet-stream"], limit: "8mb" }), async (req, res) => {
  try {
    const { type } = auth(req);
    const sec = type.sections.find((s) => s.key === req.query.sec) || type.sections[0];
    if (!sec) throw httpErr(400, "No sections set up.");
    const c = creds(sec.domain);
    if (!req.body || !req.body.length) return res.status(400).json({ error: "No picture received." });
    const mime = /^image\//.test(req.get("content-type") || "") ? req.get("content-type") : "image/jpeg";
    const fileName = "listing-" + Date.now() + "-" + crypto.randomBytes(3).toString("hex") + (mime === "image/png" ? ".png" : ".jpg");
    const up = await wix(c, "POST", "/site-media/v1/files/generate-upload-url", { mimeType: mime, fileName });
    const put = await fetch(up.uploadUrl + (up.uploadUrl.includes("?") ? "&" : "?") + "filename=" + encodeURIComponent(fileName), { method: "PUT", headers: { "Content-Type": mime }, body: req.body });
    const text = await put.text();
    if (!put.ok) throw new Error(`upload ${put.status} ${text.slice(0, 200)}`);
    const file = (JSON.parse(text).file) || {};
    const im = (file.media && file.media.image && file.media.image.image) || {};
    const id = im.id || file.id;
    res.json({ image: id ? `wix:image://v1/${id}/${fileName}#originWidth=${im.width || 1200}&originHeight=${im.height || 1200}` : file.url, site: sec.domain });
  } catch (e) { console.error("[add-listing] photo", e.message); res.status(e.status || 500).json({ error: e.status ? e.message : "The picture didn't upload. Try again." }); }
});

router.post("/save", async (req, res) => {
  try {
    const { p, type } = auth(req);
    const b = req.body || {};
    const sec = sectionOf(type, b.sec);
    const title = clean(b.title, 120);
    if (!title) return res.status(400).json({ error: `Give the ${type.itemWord} a name.` });
    const photos = (Array.isArray(b.photos) ? b.photos : []).filter((x) => typeof x === "string" && /^(wix:image:\/\/|https:\/\/)/.test(x)).slice(0, CFG().maxPhotos || 10);
    if (!photos.length) return res.status(400).json({ error: "Add at least one picture." });

    const { row, k } = await getDealer(p.dealer);
    const dealer = dealerOut(row, k);
    const { c, coll, m } = await sectionColl(sec);
    if (!m.dealer) return res.status(500).json({ error: `Lokaal needs to add a "Dealer ID" column to ${sec.collectionName} first. Please contact Lokaal.` });
    const spots = spotsOf(row, k);
    const mine = await dealerListings(type, row._id);
    if (mine.length >= spots)
      return res.status(402).json({ plans: true, error: spots <= (CFG().freeSpots || 1)
        ? `Your free listing is in use. When it sells, remove it to free the spot, or get 5, 15 or 30 spots with a plan.`
        : `All ${spots} of your spots are in use. Remove a sold listing to free a spot, or get a bigger plan.` });

    const data = { [m.title]: title, [m.dealer]: row._id };
    const put = (key, v) => { if (key && v !== undefined && v !== null && v !== "") data[key] = v; };
    if (m.desc) { const d = String(b.description || "").slice(0, 4000).trim(); if (d) data[m.desc] = m.descRich ? d.split(/\n{2,}/).map((x) => "<p>" + x.replace(/[<>&]/g, (ch) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;" }[ch])).replace(/\n/g, "<br>") + "</p>").join("") : d; }
    if (m.price && b.price) { const f = fieldOf(coll, [m.price]); const n = Number(String(b.price).replace(/[$,\s]/g, "")); put(m.price, f && f.type === "NUMBER" ? (isFinite(n) ? n : undefined) : clean(b.price, 40)); }
    put(m.image, photos[0]);
    if (m.gallery) data[m.gallery] = photos.map((src) => ({ type: "image", src, title }));
    const city = clean(b.city, 60) || dealer.city;
    put(m.city, city);
    put(m.region, clean(b.region, 60) || dealer.region);
    put(m.seller, dealer.name); put(m.phone, dealer.phone); put(m.email, dealer.email);
    const address = clean(b.address, 200);
    if (m.address || m.lat) {
      const street = address || (dealer.address || "").replace(new RegExp(",\\s*" + city.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + ".*$", "i"), "");
      const spot = street ? await geocode(street, city) : null;
      if (m.address && street) data[m.address] = m.addressObj
        ? Object.assign({ formatted: `${street}, ${city}, TX`, city, subdivision: "TX", country: "US" }, spot ? { location: { latitude: spot.lat, longitude: spot.lng } } : {})
        : `${street}, ${city}, TX`;
      if (spot && m.lat && m.lng) { data[m.lat] = spot.lat; data[m.lng] = spot.lng; }
    }
    // the extra columns (Year, Make, Mileage, Bedrooms…)
    const extras = b.extra && typeof b.extra === "object" ? b.extra : {};
    for (const f of extraFields(coll, m)) {
      const v = extras[f.key];
      if (v === undefined || v === null || v === "") continue;
      if (f.type === "BOOLEAN") data[f.key] = v === true || v === "true";
      else if (f.type === "NUMBER") { const n = Number(String(v).replace(/[$,\s]/g, "")); if (isFinite(n)) data[f.key] = n; }
      else data[f.key] = clean(v, 300);
    }
    const out = await wix(c, "POST", "/wix-data/v2/items", { dataCollectionId: coll.id, dataItem: { data } });
    res.json({ ok: true, id: out.dataItem && out.dataItem.id, used: mine.length + 1, spots, live: dealer.live, goesLive: dealer.goesLive });
  } catch (e) { console.error("[add-listing] save", e.message); res.status(e.status || 500).json(Object.assign({ error: e.status ? e.message : "Saving didn't work. Try again." }, e.plans ? { plans: true } : {})); }
});

router.post("/remove", async (req, res) => {
  try {
    const { p, type } = auth(req);
    const b = req.body || {};
    const sec = sectionOf(type, b.sec);
    const { c, coll, m } = await sectionColl(sec);
    const r = await wix(c, "GET", `/wix-data/v2/items/${encodeURIComponent(String(b.id || ""))}?dataCollectionId=${encodeURIComponent(coll.id)}`);
    const item = r.dataItem && r.dataItem.data;
    if (!item || !m.dealer || item[m.dealer] !== p.dealer) return res.status(404).json({ error: "That listing wasn't found." });
    await wix(c, "DELETE", `/wix-data/v2/items/${encodeURIComponent(String(b.id))}?dataCollectionId=${encodeURIComponent(coll.id)}`);
    res.json({ ok: true });
  } catch (e) { console.error("[add-listing] remove", e.message); res.status(e.status || 500).json({ error: e.status ? e.message : "Removing didn't work. Try again." }); }
});

router.post("/regions", async (req, res) => {
  try {
    const { p, type } = auth(req);
    const { row, k } = await getDealer(p.dealer);
    if (!k.extraRegions) return res.status(500).json({ error: "Lokaal needs to add an Extra Regions column first. Please contact Lokaal." });
    const allowed = Object.keys(type.regions || {});
    const want = (Array.isArray((req.body || {}).regions) ? req.body.regions : []).map((x) => clean(x, 60)).filter((x) => allowed.includes(x));
    const max = regionsOf(row, k) - 1;
    if (want.length > max) return res.status(402).json({ plans: true, error: max ? `Your plan covers ${max} extra region${max > 1 ? "s" : ""}.` : "Showing in more regions comes with a 2- or 3-region plan." });
    const { c, coll } = await dealersColl();
    const data = Object.assign({}, row, { [k.extraRegions]: want.join(", ") });
    await wix(c, "PUT", `/wix-data/v2/items/${encodeURIComponent(row._id)}`, { dataCollectionId: coll.id, dataItem: { id: row._id, data } });
    res.json({ ok: true, extraRegions: want });
  } catch (e) { console.error("[add-listing] regions", e.message); res.status(e.status || 500).json({ error: e.status ? e.message : "Saving didn't work. Try again." }); }
});

// creates the Dealers collection on Home1 if it isn't there yet (only the site owner can read it)
router.get("/setup", async (req, res) => {
  const cfg = CFG(), domain = cfg.dealersDomain || "lokaalhome1.com", name = cfg.dealersCollection || "Dealers";
  try {
    const c = creds(domain);
    try { const coll = await collection(c, domain, name); return res.json({ ok: true, already: true, collection: coll.displayName || coll.id }); } catch (e) {}
    const T = (key, displayName, type) => ({ key, displayName, type });
    await wix(c, "POST", "/wix-data/v2/collections", { collection: {
      id: name, displayName: name,
      fields: [T("title", "Business Name", "TEXT"), T("dealerCode", "Dealer Code", "TEXT"), T("type", "Type", "TEXT"), T("phone", "Phone", "TEXT"),
        T("email", "Email", "TEXT"), T("contactName", "Contact Name", "TEXT"), T("address", "Address", "TEXT"), T("city", "City", "TEXT"),
        T("region", "Region", "TEXT"), T("website", "Website", "TEXT"), T("spots", "Spots", "NUMBER"), T("active", "Active", "BOOLEAN"), T("goesLive", "Goes Live", "DATETIME"),
        T("plan", "Plan", "TEXT"), T("planUntil", "Plan Until", "DATETIME"), T("regions", "Regions", "NUMBER"), T("extraRegions", "Extra Regions", "TEXT")],
      permissions: { insert: "ADMIN", update: "ADMIN", remove: "ADMIN", read: "ADMIN" },
    } });
    res.json({ ok: true, created: name, on: domain });
  } catch (e) { res.status(500).json({ ok: false, error: e.message, doItByHand: `In the Home1 CMS make a collection named ${name} with: Business Name (Title), Dealer Code, Type, Phone, Email, Contact Name, Address, City, Region, Website (text), Spots (number), Active (boolean), Goes Live (date and time), Plan (text), Plan Until (date and time), Regions (number), Extra Regions (text). Set its permissions so only Admin can read.` }); }
});

router.get("/debug", async (req, res) => {
  const out = { dealers: {}, types: {} };
  try { const { coll, k } = await dealersColl(); out.dealers = { collection: coll.displayName || coll.id, columns: Object.fromEntries(Object.entries(k).map(([r, v]) => [r, v || "MISSING"])) }; }
  catch (e) { out.dealers = { error: e.message, fix: "open /api/add-listing/setup once to create it" }; }
  for (const key of Object.keys(CFG().types)) {
    const type = typeOf(key), t = (out.types[key] = {});
    for (const sec of type.sections) {
      try { const { coll, m } = await sectionColl(sec); t[sec.key] = { collection: coll.displayName || coll.id, on: sec.domain, dealerIdColumn: m.dealer || "MISSING — add a Text column named Dealer ID", columns: m, extras: extraFields(coll, m).map((f) => f.label) }; }
      catch (e) { t[sec.key] = { error: e.message }; }
    }
  }
  res.set("Cache-Control", "no-store").json(out);
});

// ---------- used by routes/vehicles.js, equipment.js, properties.js ----------
// items: [{ dealer: "<Dealers row id>" or "", created }]. Listings from a dealer still in review (or unticked
// Active) are hidden; a dealer with more listings than spots shows only the oldest ones. Others pass through.
async function dealerRules(items) {
  if (!items.some((it) => it.dealer)) return items;
  let rows, k;
  try { const d = await dealersColl(); k = d.k; rows = await queryAll(d.c, d.coll.id); }
  catch (e) { console.error("[add-listing] dealer rules", e.message); return items.filter((it) => !it.dealer); }
  const byId = Object.fromEntries(rows.map((r) => [r._id, r]));
  const count = {};
  return items.slice().sort((a, b) => (a.created || 0) - (b.created || 0)).filter((it) => {
    if (!it.dealer) return true;
    const r = byId[it.dealer];
    if (!r || !isLive(r, k)) return false;
    count[it.dealer] = (count[it.dealer] || 0) + 1;
    if (count[it.dealer] > spotsOf(r, k)) return false;
    const also = extraRegionsOf(r, k);
    if (also.length) it.alsoRegions = also;
    return true;
  }).concat([]).sort((a, b) => items.indexOf(a) - items.indexOf(b));
}

// ---------- used by routes/subscriptions.js ----------
// plans: Map of normalized Dealer Code -> { code, spots, regions, plan, until } from ACTIVE orders.
// Sets Spots / Regions / Plan / Plan Until on the matching dealer; clears them when the plan has ended.
// Rows with Plan empty (Spots typed by hand) are left alone. Codes are never written to the report.
async function applyDealerPlans(plans, rep) {
  const out = { paidDealers: plans.size, changes: 0, unmatched: 0 };
  let d;
  try { d = await dealersColl(); } catch (e) { rep.errors.push("dealers: " + e.message.slice(0, 150)); return out; }
  const { c, coll, k } = d;
  if (!k.code || !k.spots || !k.plan) { if (plans.size) rep.errors.push("Dealers needs Dealer Code, Spots and Plan columns for plan purchases"); return out; }
  const rows = await queryAll(c, coll.id);
  const seen = new Set();
  for (const row of rows) {
    const code = norm(row[k.code]);
    if (!code) continue;
    const a = plans.get(code);
    let next = null;
    if (a) {
      seen.add(code);
      const untilMs = a.until ? dateMs(a.until) : null;
      if (Number(row[k.spots]) !== a.spots || String(row[k.plan] || "") !== a.plan || (k.regions && regionsOf(row, k) !== (a.regions || 1)) ||
          (k.planUntil && untilMs !== dateMs(row[k.planUntil]))) {
        next = Object.assign({}, row, { [k.spots]: a.spots, [k.plan]: a.plan });
        if (k.regions) next[k.regions] = a.regions || 1;
        if (k.planUntil) next[k.planUntil] = untilMs ? { $date: new Date(untilMs).toISOString() } : null;
      }
    } else if (String(row[k.plan] || "").trim()) {
      next = Object.assign({}, row, { [k.spots]: null, [k.plan]: "" });
      if (k.regions) next[k.regions] = null;
      if (k.planUntil) next[k.planUntil] = null;
    }
    if (!next) continue;
    try {
      await wix(c, "PUT", `/wix-data/v2/items/${encodeURIComponent(row._id)}`, { dataCollectionId: coll.id, dataItem: { id: row._id, data: next } });
      out.changes++;
      rep.changes.push(`DEALER ${clean(row[k.name], 60)} · ${a ? `${a.plan} → ${a.spots} spots${a.regions > 1 ? `, ${a.regions} regions` : ""}` : "plan ended → back to free"}`);
    } catch (e) { rep.errors.push(`dealer ${clean(row[k.name], 60)}: ${e.message.slice(0, 150)}`); }
  }
  for (const code of plans.keys()) if (!seen.has(code)) { out.unmatched++; rep.errors.push(`a dealer plan was paid with a code that matches no dealer (ends …${code.slice(-2)})`); }
  return out;
}

module.exports = router;
module.exports.dealerRules = dealerRules;
module.exports.applyDealerPlans = applyDealerPlans;
