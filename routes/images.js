// routes/images.js — your own pictures for the app, from one Wix CMS collection ("Lokaal Images")
// GET /api/images            -> { tiles:{home key -> {image,link,title}}, ads:{page -> [{image,link,title}]} }
// GET /api/images?debug=1    -> collection found, columns seen, rows read, errors
// GET /api/images?refresh=1  -> skip the 5-minute cache
//
// Columns in "Lokaal Images" (set in config/images.json):
//   Title  (Text)   - your name for the picture
//   Image  (Image)  - the picture
//   Kind   (Text)   - "Tile" = a home page tile photo, "Ad" = a default ad for empty ad spots
//   Page   (Text)   - Tile: which tile (Restaurants, Stores, Biz Cards, Exchange, Vehicles, Equipment, Properties, Community)
//                     Ad:   which page shows it (Home, Restaurants, ... or All for every page)
//   Link   (URL)    - optional: where a tap goes
//   Order  (Number) - optional: lower shows first
//   Active (Boolean)- optional: unticked = hidden

const express = require("express");
const fs = require("fs");
const path = require("path");

const router = express.Router();
const CONFIG_DIR = path.join(__dirname, "..", "config");
const WIX = "https://www.wixapis.com/wix-data/v2";
const CACHE_MS = 5 * 60 * 1000;
let cache = { at: 0, data: null, debug: null };

const norm = (s) => String(s || "").toLowerCase().replace(/[^a-z0-9]/g, "");
const bareDomain = (d) => String(d || "").toLowerCase().replace(/^https?:\/\//, "").replace(/^www\./, "").replace(/\/.*$/, "");
function readJson(file) { try { return JSON.parse(fs.readFileSync(path.join(CONFIG_DIR, file), "utf8")); } catch (e) { return null; } }

function findWixCreds(domain) {
  const want = bareDomain(domain);
  const cfg = readJson("sites.json");
  if (!cfg) return { error: "config/sites.json not found or not valid JSON" };
  const list = Array.isArray(cfg) ? cfg : cfg.sites || [];
  const match = list.find((s) => bareDomain(s.domain) === want);
  if (!match) return { error: `no site with domain ${want} in config/sites.json` };
  const c = {
    apiKey: process.env.WIX_API_KEY_SERVER || process.env[match.apiKeyEnv],
    accountId: process.env[match.accountIdEnv],
    siteId: process.env[match.siteIdEnv],
  };
  if (!c.apiKey || !c.accountId || !c.siteId) return { error: `Render env vars for ${want} are not set` };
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
function wixImage(v) {
  if (!v) return "";
  if (Array.isArray(v)) v = v[0];
  if (v && typeof v === "object") v = v.src || v.url || v.image || "";
  v = String(v || "");
  const m = v.match(/^wix:image:\/\/v1\/([^/#]+)/);
  if (m) return `https://static.wixstatic.com/media/${m[1]}`;
  return v.startsWith("http") ? v : "";
}
function url(v) {
  if (v && typeof v === "object") v = v.url || v.href || "";
  const s = String(v || "").trim();
  if (!s) return "";
  if (/^(https?:|tel:|mailto:|\/)/i.test(s)) return s;
  return "https://" + s;
}

// page names people might type -> the page keys the app uses
const PAGE_KEYS = {
  home: "home", all: "all", every: "all", restaurants: "restaurants", restaurant: "restaurants", stores: "stores", store: "stores",
  bizcards: "bizcards", businesscards: "bizcards", bizcard: "bizcards", exchange: "exchange", vehicles: "vehicles", vehicle: "vehicles",
  equipment: "equipment", properties: "properties", property: "properties", realestate: "properties", community: "community", apps: "apps", appstools: "apps",
};

async function load() {
  const cfg = readJson("images.json") || {};
  const dbg = { domain: cfg.domain, collectionName: cfg.collectionName, found: null, fieldsSeen: [], rows: 0, used: 0, errors: [] };
  const out = { tiles: {}, ads: {} };
  const c = findWixCreds(cfg.domain || "lokaalhub.com");
  if (c.error) { dbg.errors.push(c.error); return { out, dbg }; }
  try {
    const cols = (await wix(c, "GET", "/collections?paging.limit=200")).collections || [];
    const n = norm(cfg.collectionName || "Lokaal Images");
    const coll = cols.find((x) => norm(x.displayName) === n) || cols.find((x) => norm(x.id) === n);
    if (!coll) { dbg.errors.push(`collection "${cfg.collectionName}" not found on ${cfg.domain} (fine until you make it)`); return { out, dbg }; }
    dbg.found = coll.displayName || coll.id;
    const fields = coll.fields || [];
    dbg.fieldsSeen = fields.map((f) => f.displayName || f.key);
    const key = (names) => { for (const w of names) { const f = fields.find((x) => norm(x.displayName) === norm(w) || norm(x.key) === norm(w)); if (f) return f.key; } return null; };
    const F = { title: key(["title", "name"]) || "title", image: key(["image", "picture", "photo"]), kind: key(["kind", "type"]),
      page: key(["page", "tile", "section"]), link: key(["link", "url"]), order: key(["order", "sort"]), active: key(["active", "show", "on"]) };
    dbg.fieldMap = F;
    const rows = [];
    for (let offset = 0; offset < 1000; offset += 100) {
      const r = await wix(c, "POST", "/items/query", { dataCollectionId: coll.id, query: { paging: { limit: 100, offset } } });
      const page = (r.dataItems || []).map((d) => d.data || {});
      rows.push(...page);
      if (page.length < 100) break;
    }
    dbg.rows = rows.length;
    rows.sort((a, b) => (Number(a[F.order]) || 999) - (Number(b[F.order]) || 999));
    for (const r of rows) {
      if (F.active && r[F.active] === false) continue;
      const image = wixImage(F.image && r[F.image]);
      if (!image) continue;
      const kind = norm(F.kind && r[F.kind]) || "ad";
      const pages = String((F.page && r[F.page]) || "all").split(/[,;/]+/).map((p) => PAGE_KEYS[norm(p)] || norm(p)).filter(Boolean);
      const pic = { image, link: url(F.link && r[F.link]), title: String(r[F.title] || "").trim() };
      for (const p of pages) {
        if (kind.startsWith("tile")) { if (!out.tiles[p]) out.tiles[p] = pic; }
        else (out.ads[p] = out.ads[p] || []).push(pic);
      }
      dbg.used++;
    }
  } catch (e) { dbg.errors.push(e.message); }
  return { out, dbg };
}

router.get("/", async (req, res) => {
  try {
    if (req.query.refresh || req.query.debug || !cache.data || Date.now() - cache.at > CACHE_MS) {
      const { out, dbg } = await load();
      cache = { at: Date.now(), data: out, debug: dbg };
    }
    res.set("Cache-Control", "no-store");
    if (req.query.debug) return res.json(cache.debug);
    res.json(cache.data);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

module.exports = router;
