// routes/storeitems.js — every store item that shows on the All Products pages, for the home page search
// GET /api/store-items          -> { items:[{ id, title, price, image, store, city, region, cat, category, sub, desc, barcode, link }] }
// GET /api/store-items?debug=1  -> counts per site
//
// Same rules as the All Products page: only stores that are live (new sign-ups wait 24 hours; "Active" unticked = hidden),
// and each store's free limit (5 categories, 5 items in each — more if they bought a plan), oldest items keep their spots.
// Tapping an item opens its Wix item page inside the app (public/view.html).

const express = require("express");
const { helpers: H } = require("./additem");

const router = express.Router();
const TTL = 5 * 60 * 1000;
let cache = { at: 0, data: null, debug: null };

function wixImage(v) {
  if (Array.isArray(v)) v = v[0] && (v[0].src || v[0]);
  if (v && typeof v === "object") v = v.src || v.url || "";
  const m = String(v || "").match(/^wix:image:\/\/v1\/([^/#]+)/);
  return m ? `https://static.wixstatic.com/media/${m[1]}` : (/^https?:/.test(String(v || "")) ? String(v) : "");
}
const dateOf = (v) => { const t = Date.parse(v && typeof v === "object" ? v.$date || "" : v || ""); return isFinite(t) ? t : 0; };
function isLive(s) {
  if (s.active === true) return true;
  if (s.active === false) return false;
  const t = dateOf(s.goesLive);
  return !t || t <= Date.now();
}
function cityOf(s) {
  if (s.city) return String(s.city).trim();
  const a = s.address;
  if (a && typeof a === "object" && a.city) return a.city;
  const parts = String((a && a.formatted) || a || "").split(",").map((x) => x.trim()).filter(Boolean);
  return parts.length >= 3 ? parts[parts.length - 2] : "";
}

async function loadSite(key, site, dbg) {
  const cfg = H.CFG();
  const c = H.creds(site.domain);
  const scoll = await H.collection(c, site.domain, cfg.storesCollection || "FeaturedStores");
  const icoll = await H.collection(c, site.domain, site.itemsCollection);
  const m = H.itemMap(icoll);
  const [stores, items, tree] = await Promise.all([H.queryAll(c, scoll.id), H.queryAll(c, icoll.id), H.categoryTree(c, site.domain)]);
  // when two store categories share one site (Shopping & Gifts + Groceries on Home1), each store counts under its own category
  const byStore = Object.fromEntries(stores.filter(isLive).filter((s) => H.siteKeyOfCategory(s.category, site.domain) === key).map((s) => [s._id, s]));
  const byId = Object.fromEntries(tree.map((r) => [r.id, r]));
  const host = "https://www." + String(site.domain).replace(/^https?:\/\//, "").replace(/^www\./, "").replace(/\/.*$/, "");
  // oldest first, so the oldest items keep their free spots (same as the All Products page)
  items.sort((a, b) => dateOf(a._createdDate) - dateOf(b._createdDate));
  const cats = {}, per = {}, out = [];
  for (const it of items) {
    const st = byStore[H.refId(m.store ? it[m.store] : "")];
    if (!st) continue;
    const leaf = m.subcategory ? byId[H.refId(it[m.subcategory])] : null;
    const top = leaf ? H.topOf(leaf.id, byId) : null;
    const main = top ? top.title : "Other";
    const lim = H.limitsFor(st);
    const used = cats[st._id] || (cats[st._id] = []);
    if (!used.includes(main)) { if (used.length >= lim.categories) continue; used.push(main); }
    const k = st._id + "|" + main;
    per[k] = (per[k] || 0) + 1;
    if (per[k] > lim.itemsPerCategory) continue;
    const gal = m.gallery && Array.isArray(it[m.gallery]) ? it[m.gallery] : [];
    out.push({
      id: it._id, cat: key, category: site.category,
      title: String(it[m.title] || "").trim(), price: m.price ? String(it[m.price] || "").trim() : "",
      image: wixImage(m.image ? it[m.image] : "") || wixImage(gal),
      store: st.title || "", city: cityOf(st), region: String(st.region || "").trim(),
      main, sub: leaf && leaf !== top ? leaf.title : "",
      desc: m.description ? String(it[m.description] || "").replace(/<[^>]+>/g, " ").slice(0, 300) : "",
      barcode: m.barcode ? String(it[m.barcode] || "") : "",
      link: "/view?u=" + encodeURIComponent(host + "/item/" + it._id),
    });
  }
  dbg[key] = { domain: site.domain, stores: stores.length, liveStores: Object.keys(byStore).length, items: items.length, shown: out.length };
  return out;
}

router.get("/", async (req, res) => {
  try {
    if (req.query.debug || !cache.data || Date.now() - cache.at > TTL) {
      const dbg = {}, all = [];
      for (const [key, site] of Object.entries(H.CFG().sites || {})) {
        try { all.push(...(await loadSite(key, site, dbg))); } catch (e) { dbg[key] = { domain: site.domain, error: e.message }; }
      }
      cache = { at: Date.now(), data: all.filter((x) => x.title), debug: dbg };
    }
    res.set("Cache-Control", "no-store");
    if (req.query.debug) return res.json(cache.debug);
    res.json({ items: cache.data });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

module.exports = router;
