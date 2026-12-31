// routes/adsWix.js — shared Wix helpers for the Ads admin (routes/adsadmin.js) and Home ads (routes/home.js)
// Ads live in each Wix site's "Biz Listings" collection: Page, Title, Ad Image, Ad Link, Ad Start, Ad End, Ad Active, Order (+ optional Region).
const fs = require("fs");
const path = require("path");

const CONFIG_DIR = path.join(__dirname, "..", "config");
const WIX = "https://www.wixapis.com";
const norm = (s) => String(s || "").toLowerCase().replace(/[^a-z0-9]/g, "");
const bareDomain = (d) => String(d || "").toLowerCase().replace(/^https?:\/\//, "").replace(/^www\./, "").replace(/\/.*$/, "");
function readJson(file) { try { return JSON.parse(fs.readFileSync(path.join(CONFIG_DIR, file), "utf8")); } catch (e) { return null; } }

// sites not in sites.json (lokaalr1.com) are listed as "extraSites" in restaurants-sites.json / community-sites.json
function extraSites() {
  return ["restaurants-sites.json", "community-sites.json"].flatMap((f) => (readJson(f) || {}).extraSites || []);
}
// every site the server knows: config/sites.json + restaurants-sites.json extraSites
function listSites() {
  const cfg = readJson("sites.json");
  const list = cfg ? (Array.isArray(cfg) ? cfg : cfg.sites || []) : [];
  const out = [];
  for (const s of list.concat(extraSites())) {
    const d = bareDomain(s.domain);
    if (d && !out.includes(d)) out.push(d);
  }
  return out;
}

// same lookup as routes/restaurants.js
function findWixCreds(domain) {
  const want = bareDomain(domain);
  const cfg = readJson("sites.json");
  if (!cfg) return { error: "config/sites.json not found or not valid JSON" };
  const list = Array.isArray(cfg) ? cfg : cfg.sites || [];
  let match = list.find((s) => bareDomain(s.domain) === want);
  if (!match) {
    const extra = extraSites().find((s) => bareDomain(s.domain) === want);
    if (!extra) return { error: `no site with domain ${want}` };
    const base = list[0] || {};
    match = { siteId: want, apiKeyEnv: extra.apiKeyEnv || base.apiKeyEnv, accountIdEnv: extra.accountIdEnv || base.accountIdEnv, siteIdEnv: extra.siteIdEnv };
  }
  const c = { apiKey: process.env.WIX_API_KEY_SERVER || process.env[match.apiKeyEnv], accountId: process.env[match.accountIdEnv], siteId: process.env[match.siteIdEnv] };
  if (!c.siteId) return { error: `Render env var ${match.siteIdEnv} (site ID for ${want}) is not set` };
  if (!c.apiKey || !c.accountId) return { error: `API key / account ID env vars for ${want} not set on Render` };
  return c;
}
function headers(c, type) {
  return { "Content-Type": type || "application/json", Authorization: c.apiKey, "wix-account-id": c.accountId, "wix-site-id": c.siteId };
}
async function wix(c, method, url, body) {
  const res = await fetch(WIX + "/wix-data/v2" + url, { method, headers: headers(c), body: body ? JSON.stringify(body) : undefined });
  const text = await res.text();
  if (!res.ok) throw new Error(`Wix ${res.status} ${text.slice(0, 200)}`);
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

// Biz Listings collection + which field key is which
const ROLES = {
  title: ["title", "name", "businessname"],
  page: ["page"], region: ["region", "adregion"], town: ["town", "city"],
  adImage: ["adimage"], adLink: ["adlink"], adStart: ["adstart"], adEnd: ["adend"], adActive: ["adactive"], order: ["order"],
  adTitle: ["adtitle"], adCity: ["adcity"],
};
async function bizListings(domain) {
  const c = findWixCreds(domain);
  if (c.error) throw new Error(c.error);
  const colls = (await wix(c, "GET", "/collections?paging.limit=200")).collections || [];
  const cfg = readJson("restaurants-sites.json") || {};
  const coll = findCollection(colls, cfg.listingsCollectionName || "Biz Listings");
  if (!coll) throw new Error(`no "Biz Listings" collection on ${bareDomain(domain)}`);
  const fields = coll.fields || [];
  const map = {}, types = {};
  for (const [role, names] of Object.entries(ROLES)) {
    const f = names.map((w) => fields.find((x) => norm(x.displayName) === norm(w) || norm(x.key) === norm(w))).find(Boolean);
    map[role] = f ? f.key : null;
    types[role] = f ? f.type : null;
  }
  if (!map.title) map.title = "title";
  return { c, coll, map, types };
}

function wixImage(v) {
  if (!v) return "";
  if (typeof v === "object") v = v.src || v.url || v.image || "";
  v = String(v);
  const m = v.match(/^wix:image:\/\/v1\/([^/#]+)/);
  if (m) return `https://static.wixstatic.com/media/${m[1]}`;
  return v.startsWith("http") ? v : "";
}
const text = (v) => (v == null || typeof v === "object" ? "" : String(v).replace(/\s+/g, " ").trim());
function toDate(v) { if (!v) return null; const t = Date.parse(typeof v === "object" ? v.$date || "" : v); return isFinite(t) ? t : null; }

// ads for one page, live today (used by routes/home.js)
async function liveAds(domain, page) {
  const { c, coll, map } = await bizListings(domain);
  if (!map.page) return [];
  const want = norm(page).replace(/s$/, ""), now = Date.now(), out = [];
  for (const r of await queryAll(c, coll.id)) {
    if (!norm(r[map.page]).includes(want)) continue;
    if (map.adActive && r[map.adActive] === false) continue;
    const s = toDate(r[map.adStart]), e = toDate(r[map.adEnd]);
    if ((s && s > now) || (e && e + 86400000 < now)) continue;
    const image = wixImage(r[map.adImage]);
    if (!image) continue;
    out.push({ image, link: text(r[map.adLink]), title: text(r[map.title]), region: map.region ? text(r[map.region]) : "", town: map.town ? text(r[map.town]) : "", order: Number(r[map.order]) || 0 });
  }
  return out.sort((a, b) => a.order - b.order);
}

module.exports = { WIX, norm, bareDomain, readJson, listSites, findWixCreds, headers, wix, queryAll, bizListings, wixImage, text, toDate, liveAds };
