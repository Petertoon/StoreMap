// routes/communityposts.js — neighbors post jobs, garage sales and lost & found to the Community page
// (public/community-post.html), and you review them (public/community-admin.html).
//
// POST /api/community-posts/photo   (image body)                -> { image }      (8 a hour per phone/computer)
// POST /api/community-posts/submit  { type, title, details, ... } -> { ok, review }  (waits for your OK)
//      type "Alert" needs a poster code (Chamber of Commerce, city office) or your admin sign-in: goes live right away
// POST /api/community-posts/report  { id }                       -> { ok }          (3 reports hides a post)
// POST /api/community-posts/admin/login { password }            -> { token }       (COMMUNITY_ADMIN_PASSWORD on Render)
// GET  /api/community-posts/admin/posts       (x-token)         -> { pending, live }
// POST /api/community-posts/admin/:id/approve | decline | remove | feature | unfeature   (x-token)
// GET  /api/community-posts/admin/posters     (x-token)         -> alert posters (codes)
// POST /api/community-posts/admin/posters     { name }          -> new poster code
// POST /api/community-posts/admin/posters/:id/active { active } -> turn a poster's code on/off
// GET  /api/community-posts/setup                               -> makes the "Community Posts" and "Alert Posters"
//                                                                  collections on lokaalr1.com if missing
// Posts live in "Community Posts" on lokaalr1.com. Approved posts show on /community for 7 days
// (config/community-sites.json "posts.days"); then they drop off by themselves.
// You can also approve, feature or delete a post right in the Wix CMS (tick Approved / Featured).

const express = require("express");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const community = require("./community");

const router = express.Router();
router.use(express.json({ limit: "100kb" }));
const CONFIG_DIR = path.join(__dirname, "..", "config");
const WIX = "https://www.wixapis.com";
const norm = (s) => String(s || "").toLowerCase().replace(/[^a-z0-9]/g, "");
function readJson(file) { try { return JSON.parse(fs.readFileSync(path.join(CONFIG_DIR, file), "utf8")); } catch (e) { return null; } }
const CFG = () => {
  const c = readJson("community-sites.json") || {};
  return Object.assign({ domain: "lokaalr1.com", collectionName: "Community Posts", postersCollection: "Alert Posters", days: 7, hideAfterReports: 3,
    types: ["Job", "Garage Sale", "Lost", "Found", "Alert"] }, c.posts || {}, { regions: c.regions || {} });
};
const httpErr = (status, message) => Object.assign(new Error(message), { status });
const clean = (v, n) => String(v == null ? "" : v).replace(/[ \t]+/g, " ").replace(/\n{3,}/g, "\n\n").trim().slice(0, n || 200);
const digits = (p) => String(p || "").replace(/\D/g, "").replace(/^1(?=\d{10}$)/, "");
const prettyPhone = (d) => (d.length === 10 ? `(${d.slice(0, 3)}) ${d.slice(3, 6)}-${d.slice(6)}` : d);
const dateMs = (v) => { if (!v) return null; const t = Date.parse(typeof v === "object" ? v.$date || "" : v); return isFinite(t) ? t : null; };
function imgUrl(v) {
  if (!v) return "";
  if (typeof v === "object") v = v.src || v.url || "";
  const m = String(v).match(/^wix:image:\/\/v1\/([^/#]+)/);
  return m ? `https://static.wixstatic.com/media/${m[1]}` : String(v);
}

// ---------- Wix ----------
function creds() {
  const c = community.findWixCreds(CFG().domain);
  if (c.error) throw new Error(c.error);
  return c;
}
async function wix(c, method, url, body) {
  const res = await fetch(WIX + url, {
    method, headers: { "Content-Type": "application/json", Authorization: c.apiKey, "wix-account-id": c.accountId, "wix-site-id": c.siteId },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${res.status} ${text.slice(0, 300)}`);
  return text ? JSON.parse(text) : {};
}
async function findColl(c, name) {
  const out = await wix(c, "GET", "/wix-data/v2/collections?paging.limit=200");
  const n = norm(name);
  return (out.collections || []).find((x) => norm(x.displayName) === n || norm(x.id) === n) || null;
}
// column keys by name, so a collection made by hand in the CMS works too
const COLS = {
  title: ["title"], postType: ["posttype"], details: ["details", "description"], city: ["city"], region: ["region"], address: ["address", "where"],
  saleDates: ["saledates", "dates"], pay: ["pay"], jobType: ["jobtype"], contactName: ["contactname"], phone: ["phone"], email: ["email"],
  photo: ["photo", "image"], approved: ["approved"], featured: ["featured"], expires: ["expires"], postedBy: ["postedby"], reports: ["reports"],
  name: ["title", "name"], code: ["postercode", "code"], active: ["active"],
};
function keysOf(coll) {
  const out = {};
  for (const [k, names] of Object.entries(COLS)) {
    const f = (coll.fields || []).find((x) => names.includes(norm(x.displayName)) || names.includes(norm(x.key)));
    if (f) out[k] = f.key;
  }
  return out;
}
let collCache = { at: 0, posts: null, posters: null };
async function colls(c) {
  if (collCache.posts && Date.now() - collCache.at < 10 * 60 * 1000) return collCache;
  const cfg = CFG();
  const posts = await findColl(c, cfg.collectionName), posters = await findColl(c, cfg.postersCollection);
  if (!posts) throw httpErr(503, "Posting isn't set up yet. Please check back soon.");
  collCache = { at: Date.now(), posts: { id: posts.id, k: keysOf(posts) }, posters: posters ? { id: posters.id, k: keysOf(posters) } : null };
  return collCache;
}
async function queryAll(c, id) {
  const out = [];
  for (let offset = 0; offset < 3000; offset += 100) {
    const r = await wix(c, "POST", "/wix-data/v2/items/query", { dataCollectionId: id, query: { paging: { limit: 100, offset } } });
    const page = (r.dataItems || []).map((d) => Object.assign({}, d.data || {}, { _id: (d.data && d.data._id) || d.id }));
    out.push(...page);
    if (page.length < 100) break;
  }
  return out;
}
async function getItem(c, coll, id) {
  const r = await wix(c, "GET", `/wix-data/v2/items/${encodeURIComponent(id)}?dataCollectionId=${encodeURIComponent(coll)}`);
  return r.dataItem && r.dataItem.data;
}
async function putItem(c, coll, id, data) {
  await wix(c, "PUT", `/wix-data/v2/items/${encodeURIComponent(id)}`, { dataCollectionId: coll, dataItem: { id, data } });
}
async function delItem(c, coll, id) {
  await wix(c, "DELETE", `/wix-data/v2/items/${encodeURIComponent(id)}?dataCollectionId=${encodeURIComponent(coll)}`);
}

// ---------- limits + admin sign-in ----------
const hits = new Map();
function tooMany(kind, req, max, minutes) {
  const k = kind + "|" + (req.ip || ""), now = Date.now(), list = (hits.get(k) || []).filter((t) => t > now - minutes * 60000);
  list.push(now); hits.set(k, list);
  return list.length > max;
}
const ADMIN_PASSWORD = () => process.env.COMMUNITY_ADMIN_PASSWORD || "";
// tied to the password: changing COMMUNITY_ADMIN_PASSWORD signs everyone out
const adminKey = () => crypto.createHash("sha256").update("lokaal-community-admin|" + ADMIN_PASSWORD() + "|" + (process.env.WIX_API_KEY_SERVER || "")).digest();
function safeEq(a, b) { const x = Buffer.from(String(a)), y = Buffer.from(String(b)); return x.length === y.length && crypto.timingSafeEqual(x, y); }
function adminToken() {
  const body = Buffer.from(JSON.stringify({ k: "cadmin", exp: Date.now() + 14 * 864e5 })).toString("base64url");
  return body + "." + crypto.createHmac("sha256", adminKey()).update(body).digest("base64url");
}
function isAdmin(req) {
  if (!ADMIN_PASSWORD()) return false;
  const [body, sig] = String(req.get("x-token") || "").split(".");
  if (!body || !sig || !safeEq(sig, crypto.createHmac("sha256", adminKey()).update(body).digest("base64url"))) return false;
  try { const p = JSON.parse(Buffer.from(body, "base64url").toString()); return p.k === "cadmin" && p.exp > Date.now(); } catch (e) { return false; }
}
function needAdmin(req, res, next) {
  if (!ADMIN_PASSWORD()) return res.status(503).json({ error: "Set COMMUNITY_ADMIN_PASSWORD in Render to use this page." });
  if (!isAdmin(req)) return res.status(401).json({ error: "Please sign in.", signIn: true });
  next();
}
const send = (res, e, where) => {
  if (!e.status) console.error("[community-posts]", where, e.message);
  res.status(e.status || 500).json({ error: e.status ? e.message : "Something went wrong. Please try again." });
};

// ---------- what a post looks like to the admin page ----------
function out(r, k) {
  return {
    id: r._id, type: r[k.postType] || "", title: r[k.title] || "", details: r[k.details] || "", city: r[k.city] || "", region: r[k.region] || "",
    address: r[k.address] || "", saleDates: r[k.saleDates] || "", pay: r[k.pay] || "", jobType: r[k.jobType] || "",
    contactName: r[k.contactName] || "", phone: r[k.phone] || "", email: r[k.email] || "", photo: imgUrl(r[k.photo]),
    approved: r[k.approved] === true, featured: r[k.featured] === true, expires: dateMs(r[k.expires]), postedBy: r[k.postedBy] || "",
    reports: Number(r[k.reports]) || 0, created: dateMs(r._createdDate) || 0,
  };
}

// ---------- public ----------
router.get("/options", (req, res) => {
  const cfg = CFG();
  res.json({ regions: cfg.regions, types: cfg.types, days: cfg.days });
});

router.post("/photo", express.raw({ type: ["image/*", "application/octet-stream"], limit: "8mb" }), async (req, res) => {
  try {
    if (tooMany("photo", req, 8, 60)) throw httpErr(429, "Too many pictures. Please wait a bit and try again.");
    if (!req.body || req.body.length < 500) throw httpErr(400, "No picture received.");
    const c = creds();
    const mime = /^image\/(jpeg|png|webp)$/.test(req.get("content-type") || "") ? req.get("content-type") : "image/jpeg";
    const fileName = "community-" + Date.now() + "-" + crypto.randomBytes(3).toString("hex") + (mime === "image/png" ? ".png" : mime === "image/webp" ? ".webp" : ".jpg");
    const up = await wix(c, "POST", "/site-media/v1/files/generate-upload-url", { mimeType: mime, fileName });
    const put = await fetch(up.uploadUrl + (up.uploadUrl.includes("?") ? "&" : "?") + "filename=" + encodeURIComponent(fileName), { method: "PUT", headers: { "Content-Type": mime }, body: req.body });
    const text = await put.text();
    if (!put.ok) throw new Error(`upload ${put.status} ${text.slice(0, 200)}`);
    const file = (JSON.parse(text).file) || {};
    const im = (file.media && file.media.image && file.media.image.image) || {};
    const id = im.id || file.id;
    res.json({ image: id ? `wix:image://v1/${id}/${fileName}#originWidth=${im.width || 1200}&originHeight=${im.height || 1200}` : file.url });
  } catch (e) { send(res, e, "photo"); }
});

router.post("/submit", async (req, res) => {
  try {
    const cfg = CFG(), b = req.body || {};
    const type = cfg.types.find((t) => norm(t) === norm(b.type));
    if (!type) throw httpErr(400, "Pick what you're posting.");
    const alert = type === "Alert";
    const admin = isAdmin(req);
    if (!alert && tooMany("post", req, 6, 60)) throw httpErr(429, "That's a lot of posts. Please wait an hour and try again.");
    if (alert && tooMany("alert", req, 20, 60)) throw httpErr(429, "Too many tries. Please wait a bit.");
    const title = clean(b.title, 80), details = clean(b.details, 1500);
    if (title.length < 3) throw httpErr(400, "Add a short title.");
    const city = clean(b.city, 60);
    const region = Object.keys(cfg.regions).find((r) => (cfg.regions[r] || []).some((x) => norm(x) === norm(city))) || clean(b.region, 60);
    if (!city) throw httpErr(400, "Pick the town.");
    const phone = digits(b.phone), email = clean(b.email, 120);
    if (!alert && !phone && !email) throw httpErr(400, "Add a phone number or email so people can reach you.");
    if (email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw httpErr(400, "That email doesn't look right.");
    if (phone && phone.length !== 10) throw httpErr(400, "Enter a 10-digit phone number.");
    if (!b.agree && !admin && !alert) throw httpErr(400, "Please check the box to agree to the posting rules.");
    if (type === "Garage Sale" && !clean(b.saleDates, 80)) throw httpErr(400, "Add the sale days and times.");
    if (type === "Garage Sale" && !clean(b.address, 120)) throw httpErr(400, "Add the address of the sale.");

    const c = creds();
    const { posts, posters } = await colls(c);
    // who is posting an alert: you (admin) or a poster code (Chamber, city office)
    let postedBy = "Neighbor";
    if (alert) {
      if (admin) postedBy = "Lokaal";
      else {
        const code = String(b.code || "").replace(/\s/g, "");
        if (!posters || !code) throw httpErr(401, "Town alerts need a poster code. Ask Lokaal for one.");
        const k = posters.k, list = await queryAll(c, posters.id);
        const who = list.find((r) => k.code && String(r[k.code] || "").replace(/\s/g, "") === code && r[k.active] !== false);
        if (!who) throw httpErr(401, "That poster code isn't right or is turned off.");
        postedBy = String(who[k.name || "title"] || "Poster");
      }
    }
    const k = posts.k, d = {};
    const set = (key, v) => { if (k[key] && v !== "" && v != null) d[k[key]] = v; };
    set("title", title); set("postType", type); set("details", details); set("city", city); set("region", region);
    set("address", clean(b.address, 120)); set("saleDates", clean(b.saleDates, 80));
    if (type === "Job") { set("pay", clean(b.pay, 60)); set("jobType", clean(b.jobType, 30)); }
    set("contactName", clean(b.contactName, 60)); set("phone", phone ? prettyPhone(phone) : ""); set("email", email);
    if (b.photo && /^wix:image:\/\/v1\//.test(String(b.photo))) set("photo", String(b.photo).slice(0, 400));
    const days = Math.max(1, Math.min(60, Number(b.days) > 0 && (alert || admin) ? Number(b.days) : cfg.days));
    set("expires", { $date: new Date(Date.now() + days * 864e5).toISOString() });
    set("postedBy", postedBy);
    if (k.approved) d[k.approved] = alert || admin; // neighbors' posts wait for your OK
    if (k.reports) d[k.reports] = 0;
    const r = await wix(c, "POST", "/wix-data/v2/items", { dataCollectionId: posts.id, dataItem: { data: d } });
    if (alert || admin) community.clearCache();
    res.json({ ok: true, id: r.dataItem && r.dataItem.id, review: !(alert || admin), days });
  } catch (e) { send(res, e, "submit"); }
});

router.post("/report", async (req, res) => {
  try {
    if (tooMany("report", req, 10, 60)) throw httpErr(429, "Thanks. We already have your reports.");
    const id = String((req.body && req.body.id) || "").split(":").pop().slice(0, 80);
    if (!id) throw httpErr(400, "Which post?");
    const c = creds(), { posts } = await colls(c), k = posts.k;
    const r = await getItem(c, posts.id, id);
    if (!r) throw httpErr(404, "That post is gone.");
    if (k.reports) {
      r[k.reports] = (Number(r[k.reports]) || 0) + 1;
      await putItem(c, posts.id, id, r);
      if (r[k.reports] >= CFG().hideAfterReports) community.clearCache();
    }
    res.json({ ok: true });
  } catch (e) { send(res, e, "report"); }
});

// ---------- admin ----------
router.post("/admin/login", (req, res) => {
  if (!ADMIN_PASSWORD()) return res.status(503).json({ error: "Set COMMUNITY_ADMIN_PASSWORD in Render to use this page." });
  if (tooMany("login", req, 8, 15)) return res.status(429).json({ error: "Too many tries. Wait 15 minutes and try again." });
  if (!safeEq(String((req.body && req.body.password) || ""), ADMIN_PASSWORD())) return res.status(401).json({ error: "Wrong password." });
  res.json({ token: adminToken() });
});

router.get("/admin/posts", needAdmin, async (req, res) => {
  try {
    const c = creds(), { posts } = await colls(c), k = posts.k, now = Date.now();
    const all = (await queryAll(c, posts.id)).map((r) => out(r, k)).sort((a, b) => b.created - a.created);
    res.json({
      pending: all.filter((p) => !p.approved && !(p.expires && p.expires < now)),
      live: all.filter((p) => p.approved && !(p.expires && p.expires < now)),
      reported: all.filter((p) => p.reports > 0 && !(p.expires && p.expires < now)),
    });
  } catch (e) { send(res, e, "admin posts"); }
});

const ACTS = ["approve", "decline", "remove", "feature", "unfeature"];
router.post("/admin/:id/:act", needAdmin, async (req, res) => {
  try {
    if (!ACTS.includes(req.params.act)) throw httpErr(404, "Unknown action.");
    const c = creds(), { posts } = await colls(c), k = posts.k, id = String(req.params.id);
    const act = req.params.act;
    if (act === "decline" || act === "remove") await delItem(c, posts.id, id);
    else {
      const r = await getItem(c, posts.id, id);
      if (!r) throw httpErr(404, "That post is gone.");
      if (act === "approve") {
        if (k.approved) r[k.approved] = true;
        // the 7 days start when you approve it
        if (k.expires) r[k.expires] = { $date: new Date(Date.now() + CFG().days * 864e5).toISOString() };
        if (k.reports) r[k.reports] = 0;
      }
      if ((act === "feature" || act === "unfeature") && k.featured) r[k.featured] = act === "feature";
      await putItem(c, posts.id, id, r);
    }
    community.clearCache();
    res.json({ ok: true });
  } catch (e) { send(res, e, "admin " + req.params.act); }
});

router.get("/admin/posters", needAdmin, async (req, res) => {
  try {
    const c = creds(), { posters } = await colls(c);
    if (!posters) return res.json({ posters: [], missing: true });
    const k = posters.k;
    res.json({ posters: (await queryAll(c, posters.id)).map((r) => ({ id: r._id, name: r[k.name || "title"] || "", code: r[k.code] || "", active: r[k.active] !== false })) });
  } catch (e) { send(res, e, "posters"); }
});
router.post("/admin/posters", needAdmin, async (req, res) => {
  try {
    const name = clean(req.body && req.body.name, 60);
    if (!name) throw httpErr(400, "Enter who the code is for, like Chamber of Commerce.");
    const c = creds(), { posters } = await colls(c);
    if (!posters) throw httpErr(400, "Open /api/community-posts/setup once to make the Alert Posters collection.");
    const k = posters.k, code = String(crypto.randomInt(100000, 1000000));
    const d = {}; d[k.name || "title"] = name; if (k.code) d[k.code] = code; if (k.active) d[k.active] = true;
    await wix(c, "POST", "/wix-data/v2/items", { dataCollectionId: posters.id, dataItem: { data: d } });
    res.json({ ok: true, name, code });
  } catch (e) { send(res, e, "add poster"); }
});
router.post("/admin/posters/:id/active", needAdmin, async (req, res) => {
  try {
    const c = creds(), { posters } = await colls(c);
    if (!posters || !posters.k.active) throw httpErr(400, "The Alert Posters collection needs an Active column.");
    const r = await getItem(c, posters.id, req.params.id);
    if (!r) throw httpErr(404, "Not found.");
    r[posters.k.active] = !!(req.body && req.body.active);
    await putItem(c, posters.id, req.params.id, r);
    res.json({ ok: true });
  } catch (e) { send(res, e, "poster active"); }
});

// ---------- one-time setup ----------
router.get("/setup", async (req, res) => {
  const cfg = CFG();
  const T = (key, displayName, type) => ({ key, displayName, type });
  const made = [];
  try {
    const c = creds();
    if (!(await findColl(c, cfg.collectionName))) {
      await wix(c, "POST", "/wix-data/v2/collections", { collection: {
        id: cfg.collectionName.replace(/\s+/g, ""), displayName: cfg.collectionName,
        fields: [T("title", "Title", "TEXT"), T("postType", "Post Type", "TEXT"), T("details", "Details", "TEXT"), T("city", "City", "TEXT"),
          T("region", "Region", "TEXT"), T("address", "Address", "TEXT"), T("saleDates", "Sale Dates", "TEXT"), T("pay", "Pay", "TEXT"),
          T("jobType", "Job Type", "TEXT"), T("contactName", "Contact Name", "TEXT"), T("phone", "Phone", "TEXT"), T("email", "Email", "TEXT"),
          T("photo", "Photo", "IMAGE"), T("approved", "Approved", "BOOLEAN"), T("featured", "Featured", "BOOLEAN"), T("expires", "Expires", "DATETIME"),
          T("postedBy", "Posted By", "TEXT"), T("reports", "Reports", "NUMBER")],
        permissions: { insert: "ADMIN", update: "ADMIN", remove: "ADMIN", read: "ADMIN" },
      } });
      made.push(cfg.collectionName);
    }
    if (!(await findColl(c, cfg.postersCollection))) {
      await wix(c, "POST", "/wix-data/v2/collections", { collection: {
        id: cfg.postersCollection.replace(/\s+/g, ""), displayName: cfg.postersCollection,
        fields: [T("title", "Name", "TEXT"), T("posterCode", "Poster Code", "TEXT"), T("active", "Active", "BOOLEAN")],
        permissions: { insert: "ADMIN", update: "ADMIN", remove: "ADMIN", read: "ADMIN" },
      } });
      made.push(cfg.postersCollection);
    }
    collCache = { at: 0, posts: null, posters: null };
    community.clearCache();
    res.json({ ok: true, created: made, on: cfg.domain, note: made.length ? "Done." : "Both collections were already there." });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message, doItByHand: `In the lokaalr1.com CMS make "${cfg.collectionName}" with: Title, Post Type, Details, City, Region, Address, Sale Dates, Pay, Job Type, Contact Name, Phone, Email (text), Photo (image), Approved, Featured (boolean), Expires (date and time), Posted By (text), Reports (number). And "${cfg.postersCollection}" with: Name (Title), Poster Code (text), Active (boolean). Set both so only Admin can read.` });
  }
});

module.exports = router;
