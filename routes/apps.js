// routes/apps.js — Apps & Tools page data (public/apps.html)
//
// The buttons now come from the "Apps & Tools" CMS collection on lokaalhome1.com, so you can add,
// change, hide or reorder a button in Wix without touching code. One row = one app:
//   Name, Tagline, Login URL (the "Log in" row), Info URL (the "Learn more" card), Price,
//   Icon (a built-in icon name, see the list in public/apps.html), Icon Image (your own picture, optional),
//   Show In ("Both", "Log in" or "Solutions"), Wide (big card), Order (1, 2, 3…), Active (untick to hide).
// No collection yet, or it's empty -> the page uses config/apps.json like before.
//
// GET /api/apps          -> { title, subtitle, …, apps: [...] }
// GET /api/apps/setup    -> makes the "Apps & Tools" collection and copies every app from config/apps.json into it (once)
const express = require("express");
const fs = require("fs");
const path = require("path");
const { creds } = require("./additem").helpers;

const router = express.Router();
const DOMAIN = "lokaalhome1.com";
const COLL = "Apps & Tools";
const WIX = "https://www.wixapis.com";
const norm = (s) => String(s || "").toLowerCase().replace(/[^a-z0-9]/g, "");
function fileCfg() { return JSON.parse(fs.readFileSync(path.join(__dirname, "..", "config", "apps.json"), "utf8")); }

async function wix(c, method, url, body) {
  const res = await fetch(WIX + url, {
    method, headers: { "Content-Type": "application/json", Authorization: c.apiKey, "wix-account-id": c.accountId, "wix-site-id": c.siteId },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${res.status} ${text.slice(0, 300)}`);
  return text ? JSON.parse(text) : {};
}
async function findColl(c) {
  const out = await wix(c, "GET", "/wix-data/v2/collections?paging.limit=200");
  return (out.collections || []).find((x) => norm(x.displayName) === norm(COLL) || norm(x.id) === norm(COLL)) || null;
}
const COLS = {
  name: ["name", "title"], tagline: ["tagline"], loginUrl: ["loginurl", "login"], infoUrl: ["infourl", "info", "learnmore"],
  price: ["price"], icon: ["icon"], image: ["iconimage", "image"], show: ["showin", "show"], wide: ["wide"], order: ["order", "sort"],
  active: ["active"], key: ["key"],
};
function keysOf(coll) {
  const k = {};
  for (const [name, list] of Object.entries(COLS)) {
    const f = (coll.fields || []).find((x) => list.includes(norm(x.displayName)) || list.includes(norm(x.key)));
    if (f) k[name] = f.key;
  }
  return k;
}
function imgUrl(v) {
  if (!v) return "";
  if (typeof v === "object") v = v.src || v.url || "";
  const m = String(v).match(/^wix:image:\/\/v1\/([^/#]+)/);
  return m ? `https://static.wixstatic.com/media/${m[1]}` : String(v);
}
const showOf = (v) => { const n = norm(v); return n === "login" ? "login" : n === "solutions" ? "solutions" : "both"; };

let cache = { at: 0, apps: null };
async function cmsApps() {
  if (cache.apps && Date.now() - cache.at < 2 * 60 * 1000) return cache.apps;
  const c = creds(DOMAIN);
  const coll = await findColl(c);
  if (!coll) { cache = { at: Date.now(), apps: [] }; return []; }
  const k = keysOf(coll);
  const r = await wix(c, "POST", "/wix-data/v2/items/query", { dataCollectionId: coll.id, query: { paging: { limit: 100 } } });
  const apps = (r.dataItems || []).map((d) => d.data || {}).filter((x) => x[k.name] && x[k.active] !== false).map((x) => ({
    key: String(x[k.key] || norm(x[k.name])), name: String(x[k.name]), tagline: String(x[k.tagline] || ""),
    icon: String(x[k.icon] || "").trim().toLowerCase(), image: imgUrl(x[k.image]),
    loginUrl: String(x[k.loginUrl] || "").trim(), infoUrl: String(x[k.infoUrl] || "").trim(), price: String(x[k.price] || ""),
    wide: x[k.wide] === true, show: showOf(x[k.show]), order: x[k.order] === "" || x[k.order] == null || !isFinite(Number(x[k.order])) ? 999 : Number(x[k.order]),
  })).sort((a, b) => a.order - b.order || a.name.localeCompare(b.name));
  cache = { at: Date.now(), apps };
  return apps;
}

router.get("/", async (req, res) => {
  res.set("Cache-Control", "no-store");
  let cfg;
  try { cfg = fileCfg(); } catch (e) { return res.status(500).json({ error: "config/apps.json missing or invalid: " + e.message }); }
  try {
    const apps = req.query.source === "file" ? [] : await cmsApps();
    if (apps.length) return res.json(Object.assign({}, cfg, { apps, source: "cms" }));
  } catch (e) { console.error("[apps] CMS read failed, using config/apps.json:", e.message); }
  res.json(Object.assign({}, cfg, { source: "file" }));
});

router.get("/setup", async (req, res) => {
  try {
    const c = creds(DOMAIN);
    let coll = await findColl(c), created = false;
    if (!coll) {
      const T = (key, displayName, type) => ({ key, displayName, type });
      await wix(c, "POST", "/wix-data/v2/collections", { collection: {
        id: "AppsTools", displayName: COLL,
        fields: [T("title", "Name", "TEXT"), T("tagline", "Tagline", "TEXT"), T("loginUrl", "Login URL", "URL"), T("infoUrl", "Info URL", "URL"),
          T("price", "Price", "TEXT"), T("icon", "Icon", "TEXT"), T("iconImage", "Icon Image", "IMAGE"), T("showIn", "Show In", "TEXT"),
          T("wide", "Wide", "BOOLEAN"), T("order", "Order", "NUMBER"), T("active", "Active", "BOOLEAN"), T("key", "Key", "TEXT")],
        permissions: { insert: "ADMIN", update: "ADMIN", remove: "ADMIN", read: "ADMIN" },
      } });
      coll = await findColl(c); created = true;
    }
    const k = keysOf(coll);
    const have = await wix(c, "POST", "/wix-data/v2/items/query", { dataCollectionId: coll.id, query: { paging: { limit: 100 } } });
    const haveKeys = new Set((have.dataItems || []).map((d) => norm((d.data || {})[k.key] || (d.data || {})[k.name])));
    const copied = [];
    let order = (have.dataItems || []).length;
    for (const a of fileCfg().apps || []) {
      if (haveKeys.has(norm(a.key)) || haveKeys.has(norm(a.name))) continue;
      const d = {};
      const set = (f, v) => { if (k[f] && v !== "" && v != null) d[k[f]] = v; };
      set("name", a.name); set("tagline", a.tagline); set("loginUrl", a.loginUrl); set("infoUrl", a.infoUrl); set("price", a.price);
      set("icon", a.icon); set("show", a.show === "login" ? "Log in" : a.show === "solutions" ? "Solutions" : "Both");
      set("wide", !!a.wide); set("order", ++order); set("active", true); set("key", a.key);
      await wix(c, "POST", "/wix-data/v2/items", { dataCollectionId: coll.id, dataItem: { data: d } });
      copied.push(a.name);
    }
    cache = { at: 0, apps: null };
    res.json({ ok: true, created, copied, note: `Edit the "${COLL}" collection in the lokaalhome1.com CMS to change the buttons.` });
  } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});

module.exports = router;
