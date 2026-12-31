// routes/home.js — settings for the home page (public/home.html), from config/home.json
// GET /api/home -> { title, tagline, appStoreLink, googlePlayLink, tiles, shortcuts, houseAd, ads }
// ads = paid Home ads: "Biz Listings" rows with Page = "Home" on config/home.json "adsSite" (default lokaalr1.com).
//   Optional Region field on the row: blank or "all" = every region; otherwise only people who picked that region.
//   Up to 3 rotate. Added and changed in the Ads Admin (/ads-admin).
const express = require("express");
const fs = require("fs");
const path = require("path");
const { liveAds } = require("./adsWix");
const router = express.Router();

const CACHE_MS = 5 * 60 * 1000;
let adCache = { at: 0, ads: [], error: "" };

router.get("/", async (req, res) => {
  let cfg;
  try { cfg = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "config", "home.json"), "utf8")); }
  catch (e) { return res.status(500).json({ error: "config/home.json: " + e.message }); }
  if (req.query.refresh || Date.now() - adCache.at > CACHE_MS) {
    try { adCache = { at: Date.now(), ads: await liveAds(cfg.adsSite || "lokaalr1.com", "Home"), error: "" }; }
    catch (e) { adCache = { at: Date.now(), ads: [], error: e.message }; }
  }
  res.set("Cache-Control", "no-store");
  if (req.query.debug) return res.json({ adsSite: cfg.adsSite || "lokaalr1.com", adCount: adCache.ads.length, error: adCache.error });
  res.json({ ...cfg, ads: adCache.ads });
});

module.exports = router;
