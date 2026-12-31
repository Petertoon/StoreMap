// routes/home.js — settings for the home page (public/home.html), from config/home.json
// GET /api/home -> { title, tagline, appStoreLink, googlePlayLink, tiles, shortcuts, houseAd, ads }
// ads = paid Home ads: "Biz Listings" rows with Page = "Home" on every Lokaal Wix site
//   (or only config/home.json "adsSite" when that is set).
//   Optional Region field on the row: blank or "all" = every region; otherwise only people who picked that region.
//   Up to 3 rotate. Added and changed in the Ads Admin (/ads-admin).
const express = require("express");
const fs = require("fs");
const path = require("path");
const { liveAds, listSites } = require("./adsWix");
const router = express.Router();

const CACHE_MS = 5 * 60 * 1000;
let adCache = { at: 0, ads: [], error: "" };

router.get("/", async (req, res) => {
  let cfg;
  try { cfg = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "config", "home.json"), "utf8")); }
  catch (e) { return res.status(500).json({ error: "config/home.json: " + e.message }); }
  const sites = cfg.adsSite ? [cfg.adsSite] : listSites();
  if (req.query.refresh || Date.now() - adCache.at > CACHE_MS) {
    const ads = [], errors = [];
    for (const d of sites) {
      try { ads.push(...(await liveAds(d, "Home"))); }
      catch (e) { errors.push(d + ": " + e.message); } // a site without Biz Listings is skipped
    }
    adCache = { at: Date.now(), ads: ads.sort((a, b) => a.order - b.order), error: errors.join(" | ") };
  }
  res.set("Cache-Control", "no-store");
  if (req.query.debug) return res.json({ sites, adCount: adCache.ads.length, error: adCache.error });
  res.json({ ...cfg, ads: adCache.ads });
});

module.exports = router;
