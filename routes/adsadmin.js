// routes/adsadmin.js — Ads admin API for private/ads-admin.html (page at /ads-admin)
// Sign in with the ADS_ADMIN_PASSWORD set in Render (never in GitHub).
// Edits the "Biz Listings" collection on each Wix site — the same rows the pages already read their ads from.
const express = require("express");
const crypto = require("crypto");
const W = require("./adsWix");

const router = express.Router();
const DAY = 86400000;
const secret = () => "lokaal-ads:" + (process.env.ADS_ADMIN_PASSWORD || "");
const sign = (exp) => crypto.createHmac("sha256", secret()).update(String(exp)).digest("hex");
function safeEqual(a, b) { a = Buffer.from(String(a)); b = Buffer.from(String(b)); return a.length === b.length && crypto.timingSafeEqual(a, b); }

let tries = { at: 0, n: 0 };
router.post("/login", express.json(), (req, res) => {
  if (!process.env.ADS_ADMIN_PASSWORD) return res.status(503).json({ error: "ADS_ADMIN_PASSWORD is not set in Render yet." });
  if (Date.now() - tries.at > 15 * 60000) tries = { at: Date.now(), n: 0 };
  if (++tries.n > 10) return res.status(429).json({ error: "Too many tries. Wait 15 minutes." });
  if (!safeEqual((req.body || {}).password || "", process.env.ADS_ADMIN_PASSWORD)) return res.status(401).json({ error: "Wrong password." });
  const exp = Date.now() + 30 * DAY;
  res.json({ token: exp + "." + sign(exp) });
});
function auth(req, res, next) {
  const [exp, sig] = String(req.get("x-admin-token") || "").split(".");
  if (!process.env.ADS_ADMIN_PASSWORD || !exp || !sig || Number(exp) < Date.now() || !safeEqual(sig, sign(exp))) return res.status(401).json({ error: "Please sign in again." });
  next();
}
const wrap = (fn) => (req, res) => fn(req, res).catch((e) => res.status(500).json({ error: e.message }));

router.get("/sites", auth, (req, res) => res.json({ sites: W.listSites() }));

// all Biz Listings rows on one site
router.get("/listings", auth, wrap(async (req, res) => {
  const { c, coll, map, types } = await W.bizListings(req.query.site);
  const rows = (await W.queryAll(c, coll.id)).map((r) => {
    const o = { id: r._id };
    for (const [role, key] of Object.entries(map)) {
      if (!key) continue;
      let v = r[key];
      if (role === "adImage") v = W.wixImage(v);
      else if (role === "adStart" || role === "adEnd") { const t = W.toDate(v); v = t ? new Date(t).toISOString().slice(0, 10) : ""; }
      else if (role === "adActive") v = v !== false;
      else v = v == null || typeof v === "object" ? "" : v;
      o[role] = v;
    }
    return o;
  });
  res.set("Cache-Control", "no-store");
  res.json({ collection: coll.displayName || coll.id, fields: Object.keys(map).filter((k) => map[k]), types, rows });
}));

// form values -> Wix field values
function toWix(body, map, types) {
  const data = {};
  for (const [role, key] of Object.entries(map)) {
    if (!key || !(role in body)) continue;
    let v = body[role];
    if (role === "adActive") v = v === true || v === "true";
    else if (role === "order") v = v === "" || v == null ? null : Number(v);
    else if (role === "adStart" || role === "adEnd") {
      if (!v) v = null;
      else if (types[role] === "DATE") v = String(v).slice(0, 10);
      else v = { $date: new Date(String(v).slice(0, 10) + "T12:00:00Z").toISOString() };
    } else v = String(v == null ? "" : v).trim();
    data[key] = v;
  }
  return data;
}

router.post("/listings", auth, express.json(), wrap(async (req, res) => {
  const { c, coll, map, types } = await W.bizListings(req.query.site);
  const out = await W.wix(c, "POST", "/items", { dataCollectionId: coll.id, dataItem: { data: toWix(req.body || {}, map, types) } });
  res.json({ ok: true, id: out.dataItem && out.dataItem.id });
}));

router.put("/listings/:id", auth, express.json(), wrap(async (req, res) => {
  const { c, coll, map, types } = await W.bizListings(req.query.site);
  const id = encodeURIComponent(req.params.id);
  const cur = await W.wix(c, "GET", `/items/${id}?dataCollectionId=${encodeURIComponent(coll.id)}`);
  const data = { ...((cur.dataItem && cur.dataItem.data) || {}), ...toWix(req.body || {}, map, types) }; // keeps every other field as it is
  await W.wix(c, "PUT", `/items/${id}`, { dataCollectionId: coll.id, dataItem: { id: req.params.id, data } });
  res.json({ ok: true });
}));

router.delete("/listings/:id", auth, wrap(async (req, res) => {
  const { c, coll } = await W.bizListings(req.query.site);
  await W.wix(c, "DELETE", `/items/${encodeURIComponent(req.params.id)}?dataCollectionId=${encodeURIComponent(coll.id)}`);
  res.json({ ok: true });
}));

// picture upload -> Wix Media Manager of that site; returns the picture address
router.post("/upload", auth, express.raw({ type: "image/*", limit: "8mb" }), wrap(async (req, res) => {
  const c = W.findWixCreds(req.query.site);
  if (c.error) throw new Error(c.error);
  const type = req.get("content-type") || "image/jpeg";
  const name = String(req.query.name || "ad.jpg").replace(/[^\w.\-]/g, "_").slice(0, 80);
  if (!req.body || !req.body.length) throw new Error("No picture received.");
  const g = await fetch(W.WIX + "/site-media/v1/files/generate-upload-url", { method: "POST", headers: W.headers(c), body: JSON.stringify({ mimeType: type, fileName: name }) });
  const gt = await g.text();
  if (!g.ok) throw new Error(`Wix media ${g.status} ${gt.slice(0, 200)}`);
  const up = await fetch(JSON.parse(gt).uploadUrl + "?filename=" + encodeURIComponent(name), { method: "PUT", headers: { "Content-Type": type }, body: req.body });
  const ut = await up.text();
  if (!up.ok) throw new Error(`Upload ${up.status} ${ut.slice(0, 200)}`);
  const f = (JSON.parse(ut || "{}").file) || {};
  res.json({ url: f.url || "" });
}));

module.exports = router;
