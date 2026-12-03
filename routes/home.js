// routes/home.js — settings for the home page (public/home.html), from config/home.json
// GET /api/home -> { title, tagline, appStoreLink, googlePlayLink, tiles, shortcuts, houseAd }
const express = require("express");
const fs = require("fs");
const path = require("path");
const router = express.Router();

router.get("/", (req, res) => {
  try {
    const cfg = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "config", "home.json"), "utf8"));
    res.set("Cache-Control", "no-store");
    res.json(cfg);
  } catch (e) { res.status(500).json({ error: "config/home.json: " + e.message }); }
});

module.exports = router;
