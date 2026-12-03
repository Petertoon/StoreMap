// routes/restaurants.js — Lokaal Restaurants page data API (public/restaurants.html)
// GET /api/restaurants            -> { regions, items, ads, mapLink, addLink, houseAd, timeZone }
// GET /api/restaurants?refresh=1  -> skip the 5-minute cache
// GET /api/restaurants?debug=1    -> report (collection found, fields seen, field map, counts, errors)
//
// Restaurants come from the "R1map" collection on lokaalr1.com (the same one the restaurant map uses),
// set in config/restaurants-sites.json "sources" (add more { domain, collectionName } for more regions).
// Each restaurant's own Menu link (menuUrl) opens its menu exactly as it is now.
// Paid ads: "Biz Listings" rows with Page = "Restaurants" (Title "Main Page").

const express = require("express");
const fs = require("fs");
const path = require("path");

const router = express.Router();
const CONFIG_DIR = path.join(__dirname, "..", "config");
const WIX = "https://www.wixapis.com/wix-data/v2";
const CACHE_MS = 5 * 60 * 1000;
let cache = { at: 0, data: null };

const norm = (s) => String(s || "").toLowerCase().replace(/[^a-z0-9]/g, "");
const bareDomain = (d) => String(d || "").toLowerCase().replace(/^https?:\/\//, "").replace(/^www\./, "").replace(/\/.*$/, "");
function readJson(file) { try { return JSON.parse(fs.readFileSync(path.join(CONFIG_DIR, file), "utf8")); } catch (e) { return null; } }

// ---------- Wix connection (same as community.js: lokaalr1 borrows the account key) ----------
function findWixCreds(domain) {
  const want = bareDomain(domain);
  const cfg = readJson("sites.json");
  if (!cfg) return { error: "config/sites.json not found or not valid JSON" };
  const list = Array.isArray(cfg) ? cfg : cfg.sites || [];
  let match = list.find((s) => bareDomain(s.domain) === want);
  if (!match) {
    const own = readJson("restaurants-sites.json") || {};
    const extra = (own.extraSites || []).find((s) => bareDomain(s.domain) === want);
    if (!extra) return { error: `no site with domain ${want} in config/sites.json or restaurants-sites.json extraSites` };
    const base = list[0] || {};
    match = { siteId: want, apiKeyEnv: extra.apiKeyEnv || base.apiKeyEnv, accountIdEnv: extra.accountIdEnv || base.accountIdEnv, siteIdEnv: extra.siteIdEnv };
  }
  const c = {
    apiKey: process.env.WIX_API_KEY_SERVER || process.env[match.apiKeyEnv],
    accountId: process.env[match.accountIdEnv],
    siteId: process.env[match.siteIdEnv],
    from: (match.siteId || want) + (process.env.WIX_API_KEY_SERVER ? " · server key" : " · site key"),
  };
  if (!c.siteId) return { error: `Render env var ${match.siteIdEnv} (site ID for ${want}) is not set` };
  if (!c.apiKey || !c.accountId) return { error: `API key / account ID env vars for ${want} not set on Render` };
  return c;
}
async function wix(c, method, url, body) {
  const res = await fetch(WIX + url, {
    method,
    headers: { "Content-Type": "application/json", Authorization: c.apiKey, "wix-account-id": c.accountId, "wix-site-id": c.siteId },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${res.status} ${text.slice(0, 200)}`);
  return text ? JSON.parse(text) : {};
}
function findCollection(list, name) {
  const n = norm(name);
  return list.find((x) => norm(x.displayName) === n) || list.find((x) => norm(x.id) === n);
}
async function queryAll(c, id) {
  const items = [];
  for (let offset = 0; offset < 2000; offset += 100) {
    const out = await wix(c, "POST", "/items/query", { dataCollectionId: id, query: { paging: { limit: 100, offset } } });
    const page = (out.dataItems || []).map((d) => ({ ...(d.data || {}), _id: (d.data && d.data._id) || d.id }));
    items.push(...page);
    if (page.length < 100) break;
  }
  return items;
}

// ---------- field matching ----------
const ROLES = {
  title: ["title", "name", "restaurantname"],
  lat: ["lat", "latitude"],
  lng: ["lng", "long", "longitude", "lon"],
  address: ["address", "maplocation", "location"],
  city: ["city", "town"],
  region: ["region"],
  phone: ["phone", "phonenumber"],
  menuUrl: ["menuurl", "menu", "menulink"],
  pickupUrl: ["pickupurl", "pickupmenuurl", "pickupmenu", "orderurl", "onlineorder"],
  website: ["website", "weburl"],
  image: ["image", "photos", "photo", "gallery", "mainimage"],
  status: ["status"],
  cuisine: ["cuisine", "foodtype", "category", "type"],
  rating: ["rating"],
  hours: ["hours", "storehours", "openhours"],
  desc: ["description", "about"],
  featured: ["featured"],
  order: ["order"],
  // Biz Listings
  page: ["page"], adImage: ["adimage"], adLink: ["adlink"], adStart: ["adstart"], adEnd: ["adend"], adActive: ["adactive"],
};
function mapFields(coll, overrides = {}) {
  const fields = (coll && coll.fields) || [];
  const find = (names) => {
    for (const w of names) {
      const f = fields.find((x) => norm(x.displayName) === norm(w) || norm(x.key) === norm(w));
      if (f) return f.key;
    }
    return null;
  };
  const map = {};
  for (const [role, names] of Object.entries(ROLES)) map[role] = overrides[role] || find(names);
  if (!map.title) map.title = "title";
  return map;
}

function wixImage(v) {
  if (!v) return "";
  if (typeof v === "object") v = v.src || v.url || v.image || "";
  v = String(v);
  const m = v.match(/^wix:image:\/\/v1\/([^/#]+)/);
  if (m) return `https://static.wixstatic.com/media/${m[1]}`;
  return v.startsWith("http") ? v : "";
}
function photos(v) { return (Array.isArray(v) ? v : [v]).map(wixImage).filter(Boolean).slice(0, 6); }
function text(v) { if (v == null || typeof v === "object") return ""; return String(v).replace(/\s+/g, " ").trim(); }
function toUrl(v, domain) {
  const s = text(typeof v === "object" && v ? v.url || v.href : v);
  if (!s) return "";
  if (/^https?:\/\//i.test(s)) return s;
  if (s.startsWith("/")) return `https://www.${bareDomain(domain)}${s}`;
  if (/^[^\s/]+\.[^\s/]+/.test(s)) return "https://" + s;
  return "";
}
function titleCase(s) { return s.replace(/\b[a-z]/g, (c) => c.toUpperCase()); }
function cleanCity(s) { return titleCase(text(s).replace(/[.,]+$/, "").replace(/[,\s]+(tx|texas)\.?$/i, "").toLowerCase()); }
function addressText(v) {
  if (!v) return "";
  if (typeof v === "string") return text(v);
  return text(v.formatted || v.formattedAddress || "");
}
// "123 Main St, Seminole, TX 79360" -> "Seminole"
function cityFromAddress(v) {
  if (v && typeof v === "object" && v.city) return cleanCity(v.city);
  const parts = addressText(v).split(",").map((x) => x.trim()).filter(Boolean);
  for (let i = parts.length - 1; i > 0; i--) {
    if (/^(tx|texas)\b/i.test(parts[i])) return cleanCity(parts[i - 1]);
  }
  return parts.length >= 3 ? cleanCity(parts[parts.length - 2]) : "";
}
function num(v) { const n = Number(String(v == null ? "" : v).replace(/[^0-9.\-]/g, "")); return isFinite(n) && String(v).trim() !== "" ? n : null; }
function coord(v, max) { let n = num(v); if (n == null || n === 0) return null; while (Math.abs(n) > max) n = n / 10; return n; }
function cityToRegion(city, regions) {
  const c = norm(city);
  for (const [r, list] of Object.entries(regions || {})) if (list.some((x) => norm(x) === c)) return r;
  return "";
}
function toDate(v) { if (!v) return null; const t = Date.parse(typeof v === "object" ? v.$date || "" : v); return isFinite(t) ? t : null; }

// ---------- loader ----------
async function load() {
  const cfg = readJson("restaurants-sites.json");
  if (!cfg) throw new Error("config/restaurants-sites.json missing or invalid");
  const debug = { sources: [], ads: [] };
  const items = [], ads = [];
  const sites = new Map();
  async function site(domain) {
    const key = bareDomain(domain);
    if (sites.has(key)) return sites.get(key);
    const c = findWixCreds(domain);
    let out;
    if (c.error) out = { error: c.error };
    else { try { out = { c, collections: (await wix(c, "GET", "/collections?paging.limit=200")).collections || [] }; } catch (e) { out = { error: "list collections: " + e.message }; } }
    sites.set(key, out);
    return out;
  }

  for (const src of cfg.sources || []) {
    const d = { domain: src.domain, collectionName: src.collectionName, errors: [] };
    debug.sources.push(d);
    const st = await site(src.domain);
    if (st.error) { d.errors.push(st.error); continue; }
    d.credentialsFrom = st.c.from;
    const coll = findCollection(st.collections, src.collectionName);
    d.collectionFound = coll ? coll.displayName || coll.id : null;
    if (!coll) { d.errors.push(`collection "${src.collectionName}" not found`); continue; }
    const f = mapFields(coll, src.fields);
    d.fieldsSeen = (coll.fields || []).map((x) => `${x.displayName} → ${x.key}`);
    d.fieldMap = f;
    try {
      const rows = await queryAll(st.c, coll.id);
      d.itemCount = rows.length;
      for (const r of rows) {
        const title = text(r[f.title]);
        if (!title) continue;
        const addr = r[f.address];
        const city = cleanCity(r[f.city]) || cityFromAddress(addr);
        const loc = addr && typeof addr === "object" ? addr.location || {} : {};
        const pics = photos(r[f.image]);
        items.push({
          id: `${bareDomain(src.domain).split(".")[0]}:${r._id}`,
          title,
          cuisine: text(r[f.cuisine]),
          city,
          region: text(r[f.region]) || cityToRegion(city, cfg.regions),
          address: addressText(addr),
          lat: coord(r[f.lat], 90) ?? coord(loc.latitude, 90),
          lng: coord(r[f.lng], 180) ?? coord(loc.longitude, 180),
          phone: text(r[f.phone]),
          menuUrl: toUrl(r[f.menuUrl], src.domain),
          pickupUrl: toUrl(r[f.pickupUrl], src.domain),
          website: toUrl(r[f.website], src.domain),
          image: pics[0] || "",
          photos: pics,
          status: text(r[f.status]),
          hours: text(r[f.hours]),
          rating: num(r[f.rating]),
          desc: text(r[f.desc]),
          featured: !!(f.featured && r[f.featured] === true),
          order: f.order && r[f.order] != null ? Number(r[f.order]) : null,
        });
      }
    } catch (e) { d.errors.push("items: " + e.message); }
  }

  // paid ads: Biz Listings rows with Page = Restaurants
  const want = norm(cfg.adPage || "Restaurants").replace(/s$/, "");
  const now = Date.now();
  for (const [domain, st] of sites) {
    const d = { domain, errors: [] };
    debug.ads.push(d);
    if (st.error) { d.errors.push(st.error); continue; }
    const lcoll = findCollection(st.collections, cfg.listingsCollectionName || "Biz Listings");
    d.listingsFound = lcoll ? lcoll.displayName : null;
    if (!lcoll) continue;
    const f = mapFields(lcoll);
    if (!f.page) { d.errors.push('Biz Listings has no "Page" field'); continue; }
    try {
      const rows = (await queryAll(st.c, lcoll.id)).filter((r) => norm(r[f.page]).includes(want));
      d.adRows = rows.length;
      for (const r of rows) {
        if (f.adActive && r[f.adActive] === false) continue;
        const s = toDate(r[f.adStart]), e = toDate(r[f.adEnd]);
        if ((s && s > now) || (e && e + 86400000 < now)) continue;
        const img = wixImage(r[f.adImage]);
        if (img) ads.push({ image: img, link: text(r[f.adLink]), order: Number(r[f.order]) || 0 });
      }
    } catch (e) { d.errors.push("Biz Listings: " + e.message); }
  }
  ads.sort((a, b) => a.order - b.order);
  items.sort((a, b) => (b.featured - a.featured) || ((a.order ?? 999) - (b.order ?? 999)) || a.title.localeCompare(b.title));
  return {
    regions: cfg.regions || {},
    mapLink: cfg.mapLink || "",
    addLink: cfg.addLink || "",
    houseAd: cfg.houseAd || {},
    timeZone: cfg.timeZone || "America/Chicago",
    items, ads, debug,
  };
}

router.get("/", async (req, res) => {
  try {
    if (req.query.refresh || req.query.debug || !cache.data || Date.now() - cache.at > CACHE_MS) cache = { at: Date.now(), data: await load() };
    const { debug, ...data } = cache.data;
    res.set("Cache-Control", "no-store");
    if (req.query.debug) return res.json({ cachedAt: new Date(cache.at).toISOString(), itemCount: data.items.length, adCount: data.ads.length, ...debug });
    res.json(data);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

module.exports = router;
