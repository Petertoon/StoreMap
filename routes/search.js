// routes/search.js — one search across the whole Lokaal app (used by public/home.html)
// GET /api/search?q=oil+change&region=...&city=...  -> { q, results:[{section,label,id,title,sub,city,image,link}], counts }
// GET /api/search/featured?region=&city=            -> Featured listings from every page (for "Featured near you")
// GET /api/search/meta                              -> regions + cities from every page (for the Region/City pickers)
// GET /api/search?debug=1                           -> how many items each page gave the search
//
// It does not talk to Wix itself: it asks this same server's page APIs (/api/stores, /api/bizcards, ...),
// so it uses their caches and their field matching. Index is rebuilt at most every 3 minutes.

const express = require("express");
const router = express.Router();

const PORT = process.env.PORT || 3000;
const BASE = `http://127.0.0.1:${PORT}`;
const TTL = 3 * 60 * 1000;
let index = { at: 0, items: [], counts: {}, errors: {} };
let building = null;

const norm = (s) => String(s || "").toLowerCase().replace(/[^a-z0-9 ]+/g, " ").replace(/\s+/g, " ").trim();
const cityKey = (s) => norm(s).replace(/\s+(tx|texas)$/, "");
const money = (v) => (v == null || v === "" ? "" : String(v));

// words people type -> words in the listings
const SYNONYMS = {
  mechanic: ["oil change", "auto repair", "tires", "brakes"], car: ["vehicle", "truck", "auto"], truck: ["pickup", "vehicle"],
  food: ["restaurant", "menu"], eat: ["restaurant", "food"], pizza: ["pizzeria"], tacos: ["mexican"], burger: ["burgers"],
  house: ["home", "residential"], home: ["house", "residential"], rent: ["rental", "for rent"], apartment: ["rental", "residential"],
  plumber: ["plumbing"], electrician: ["electric", "electrical"], lawn: ["mowing", "yard", "tree"], ac: ["hvac", "air conditioning"],
  church: ["churches", "ministry", "ministries"], tractor: ["equipment", "farm"], rv: ["recreational", "camper", "trailer"],
  atv: ["side by side", "utv", "recreational"], hair: ["beauty", "salon"], salon: ["beauty", "hair"], cleaning: ["cleaner", "janitorial"],
};

async function getJson(path) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 25000);
  try {
    const r = await fetch(BASE + path, { signal: ctrl.signal });
    if (!r.ok) throw new Error(`${path} ${r.status}`);
    return await r.json();
  } finally { clearTimeout(t); }
}

// one loader per page: turn that page's data into search rows
const SOURCES = {
  restaurants: { label: "Restaurants", path: "/api/restaurants", map: (d) => (d.items || []).map((x) => ({
    id: x.id, title: x.title, sub: x.cuisine || "Restaurant", words: [x.cuisine, x.desc, "restaurant food menu"],
    city: x.city, region: x.region, image: x.image, featured: x.featured, link: `/restaurants?item=${encodeURIComponent(x.id)}` })) },
  stores: { label: "Stores", path: "/api/stores", map: (d) => (d.stores || []).map((x) => ({
    id: x.id, title: x.name, sub: x.category || (x.tags || []).slice(0, 3).join(" · ") || "Store", words: [x.category, (x.tags || []).join(" "), "store shop"],
    city: x.city, region: x.region, image: (x.photos || [])[0], link: `/stores?region=${encodeURIComponent(x.region || "")}&city=${encodeURIComponent(x.city || "")}` })) },
  storeitems: { label: "Store Items", path: "/api/store-items", map: (d) => (d.items || []).map((x) => ({
    id: x.id, title: x.title, sub: [x.price ? (/^\$/.test(x.price) ? x.price : "$" + x.price) : "", x.store].filter(Boolean).join(" · ") || "Store item",
    words: [x.desc, x.main, x.sub, x.store, x.barcode, x.category, "store item product"],
    city: x.city, region: x.region, image: x.image, link: x.link })) },
  bizcards: { label: "Biz Cards", path: "/api/bizcards", map: (d) => (d.cards || []).map((x) => ({
    id: x.id, title: x.name, sub: x.trade || x.listing || "Business", words: [x.trade, x.listing, x.description],
    city: x.city, region: x.region, image: x.thumb || x.image, link: `/bizcards?${new URLSearchParams({ region: x.region || "", city: x.city || "", cat: x.cat || "", listing: x.listing || "", card: x.id })}` })) },
  exchange: { label: "Exchange", path: "/api/exchange", map: (d) => (d.items || []).map((x) => ({
    id: x.id, title: x.title, sub: [money(x.price), x.category || x.type].filter(Boolean).join(" · ") || "Exchange", words: [x.category, x.type, x.desc, x.condition],
    city: x.city, region: x.region, image: x.image, featured: x.featured, link: `/exchange?item=${encodeURIComponent(x.id)}` })) },
  vehicles: { label: "Vehicles", path: "/api/vehicles", map: (d) => (d.items || []).map((x) => ({
    id: x.id, title: x.title, sub: [money(x.price), x.type, x.make].filter(Boolean).join(" · ") || "Vehicle", words: [x.type, x.make, x.model, x.year, x.desc, x.condition],
    city: x.city, region: x.region, image: x.image, featured: x.featured, link: `/vehicles?item=${encodeURIComponent(x.id)}` })) },
  equipment: { label: "Equipment", path: "/api/equipment", map: (d) => (d.items || []).map((x) => ({
    id: x.id, title: x.title, sub: [money(x.price), x.type, x.listing].filter(Boolean).join(" · ") || "Equipment", words: [x.type, x.industry, x.make, x.desc, x.listing],
    city: x.city, region: x.region, image: x.image, featured: x.featured, link: `/equipment?item=${encodeURIComponent(x.id)}` })) },
  properties: { label: "Properties", path: "/api/properties", map: (d) => (d.items || []).map((x) => ({
    id: x.id, title: x.title, sub: [money(x.price), x.beds ? x.beds + " bed" : "", x.listing].filter(Boolean).join(" · ") || "Property", words: [x.type, x.listing, x.desc, x.sec === "com" ? "commercial" : x.sec === "vac" ? "vacation rental venue" : "home house residential"],
    city: x.city, region: x.region, image: x.image, featured: x.featured, link: `/properties?item=${encodeURIComponent(x.id)}` })) },
  community: { label: "Community", path: "/api/community", map: (d) => (d.items || []).map((x) => ({
    id: x.id, title: x.title, sub: x.subtitle || x.location || "Community", words: [x.desc, x.sec, x.subtitle, x.location, x.category, "community event church"],
    city: x.city, region: x.region, image: x.image, link: `/community?item=${encodeURIComponent(x.id)}` })) },
};

async function build() {
  const items = [], counts = {}, errors = {};
  await Promise.all(Object.entries(SOURCES).map(async ([key, src]) => {
    try {
      const rows = src.map(await getJson(src.path)).filter((r) => r.title);
      counts[key] = rows.length;
      for (const r of rows) {
        items.push({ ...r, section: key, label: src.label,
          _t: norm(r.title), _all: norm([r.title, r.sub, r.city, ...(r.words || [])].join(" ")) });
      }
    } catch (e) { errors[key] = e.message; counts[key] = 0; }
  }));
  // Lokaal's own services (always in results when the words match)
  for (const r of [{ id: "delivery", title: "Lokaal Delivery", sub: "Pickup & delivery from local businesses · instant price",
    words: ["delivery deliver delivered pickup pick up haul hauling move moving courier truck trailer food package furniture appliance feed"],
    link: "/view?u=" + encodeURIComponent("https://lokaal-delivery.onrender.com/?from=lokaal"), image: "" }]) {
    items.push({ ...r, section: "services", label: "Lokaal Services", _t: norm(r.title), _all: norm([r.title, r.sub, ...r.words].join(" ")) });
  }
  counts.services = 1;
  index = { at: Date.now(), items, counts, errors };
  return index;
}
async function getIndex() {
  if (Date.now() - index.at < TTL && index.items.length) return index;
  if (!building) building = build().finally(() => { building = null; });
  if (index.items.length) return index; // answer with the old index while the new one builds
  return building;
}

// small typo tolerance: words of 5+ letters match with one letter wrong
function near(a, b) {
  if (Math.abs(a.length - b.length) > 1) return false;
  let i = 0, j = 0, miss = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) { i++; j++; continue; }
    if (++miss > 1) return false;
    if (a.length > b.length) i++; else if (b.length > a.length) j++; else { i++; j++; }
  }
  return miss + (a.length - i) + (b.length - j) <= 1;
}
function score(item, terms) {
  let total = 0;
  const words = item._all.split(" ");
  for (const group of terms) {
    let best = 0;
    for (const t of group) {
      if (item._t.startsWith(t)) best = Math.max(best, 10);
      else if (item._t.includes(t)) best = Math.max(best, 7);
      else if (item._all.includes(t)) best = Math.max(best, 4);
      else if (t.length >= 5 && words.some((w) => near(w, t))) best = Math.max(best, 2);
    }
    if (!best) return 0; // every typed word must match something
    total += best;
  }
  return total + (item.featured ? 3 : 0);
}
function inArea(item, region, city) {
  if (city) return cityKey(item.city) === cityKey(city) || (!item.city && (!region || item.region === region));
  if (region) return !item.region || item.region === region;
  return true;
}
const pub = ({ _t, _all, words, ...rest }) => rest;

router.get("/", async (req, res) => {
  try {
    const idx = await getIndex();
    res.set("Cache-Control", "no-store");
    if (req.query.debug) return res.json({ builtAt: new Date(idx.at).toISOString(), total: idx.items.length, counts: idx.counts, errors: idx.errors });
    const q = norm(req.query.q).slice(0, 80);
    if (!q) return res.json({ q, results: [] });
    const terms = q.split(" ").filter(Boolean).map((w) => {
      const base = w.length > 3 && w.endsWith("s") ? w.slice(0, -1) : w;
      return [w, base, ...(SYNONYMS[w] || SYNONYMS[base] || [])];
    });
    const region = String(req.query.region || ""), city = String(req.query.city || "");
    const found = idx.items.filter((it) => inArea(it, region, city))
      .map((it) => ({ it, s: score(it, terms) })).filter((x) => x.s > 0)
      .sort((a, b) => b.s - a.s).slice(0, 60).map((x) => pub(x.it));
    res.json({ q, results: found });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.get("/featured", async (req, res) => {
  try {
    const idx = await getIndex();
    const region = String(req.query.region || ""), city = String(req.query.city || "");
    let list = idx.items.filter((it) => it.featured && inArea(it, region, city));
    if (!list.length) list = idx.items.filter((it) => it.featured);
    res.set("Cache-Control", "no-store");
    res.json({ items: list.slice(0, 12).map(pub) });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.get("/meta", async (req, res) => {
  try {
    const idx = await getIndex();
    const regions = {};
    for (const it of idx.items) {
      if (!it.region) continue;
      regions[it.region] = regions[it.region] || new Set();
      if (it.city) regions[it.region].add(it.city.replace(/,?\s*(tx|texas)\.?$/i, "").trim());
    }
    const out = {};
    for (const [r, set] of Object.entries(regions)) out[r] = [...set].sort();
    res.set("Cache-Control", "no-store");
    res.json({ regions: out });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// build the index shortly after start-up so the first search is quick
setTimeout(() => getIndex().catch(() => {}), 30000);

module.exports = router;
