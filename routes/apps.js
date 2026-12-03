// routes/apps.js — Apps & Tools page data (public/apps.html)
// GET /api/apps -> contents of config/apps.json (names, taglines, login links, info links, prices)
// Edit config/apps.json on GitHub to change links or add a new app; no Wix needed.
const express = require("express");
const fs = require("fs");
const path = require("path");
const router = express.Router();
router.get("/", (req, res) => {
  try {
    const cfg = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "config", "apps.json"), "utf8"));
    res.set("Cache-Control", "no-store");
    res.json(cfg);
  } catch (e) { res.status(500).json({ error: "config/apps.json missing or invalid: " + e.message }); }
});
module.exports = router;
