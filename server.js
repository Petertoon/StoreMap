// server.js
const express = require("express");
const fs = require("fs");
const path = require("path");
const storesRouter = require("./routes/stores");
const bizcardsRouter = require("./routes/bizcards");
const exchangeRouter = require("./routes/exchange");
const vehiclesRouter = require("./routes/vehicles");
const equipmentRouter = require("./routes/equipment");
const propertiesRouter = require("./routes/properties");
const communityRouter = require("./routes/community");
const subscriptionsRouter = require("./routes/subscriptions");
const restaurantsRouter = require("./routes/restaurants");
const appsRouter = require("./routes/apps");
const homeRouter = require("./routes/home");
const searchRouter = require("./routes/search");
const imagesRouter = require("./routes/images");
const addItemRouter = require("./routes/additem");
const cardToolsRouter = require("./routes/cardtools");
const storeItemsRouter = require("./routes/storeitems");
const addListingRouter = require("./routes/addlisting");
const communityPostsRouter = require("./routes/communityposts");
const adsAdminRouter = require("./routes/adsadmin"); // Ads Admin (/ads-admin)
const debugCollectionsRouter = require("./routes/debug-collections"); // TEMPORARY — remove both debug lines once sites.json is confirmed

const app = express();
const PORT = process.env.PORT || 3000;

// The website address (lokaalapp.com) opens on the home page instead of the store map.
// The Render address does too when there is no public/index.html (stops "Cannot GET /").
app.get("/", (req, res, next) => {
  if (/(^|\.)lokaalapp\.com$/i.test(req.hostname)) return res.redirect(302, "/home");
  if (!fs.existsSync(path.join(__dirname, "public", "index.html"))) return res.redirect(302, "/home");
  next();
});
// Ads Admin page — kept in private/ so it is not served as a public file; sign-in uses ADS_ADMIN_PASSWORD from Render
app.get("/ads-admin", (req, res) => { res.set("Cache-Control", "no-store"); res.sendFile(path.join(__dirname, "private", "ads-admin.html")); });
app.use(express.static(path.join(__dirname, "public"), { extensions: ["html"] })); // /stores, /bizcards, /exchange, /vehicles, /equipment, /properties, /community, /restaurants, /apps and /home serve their .html pages
app.use("/api/stores", storesRouter);
app.use("/api/bizcards", bizcardsRouter);
app.use("/api/exchange", exchangeRouter);
app.use("/api/vehicles", vehiclesRouter);
app.use("/api/equipment", equipmentRouter);
app.use("/api/properties", propertiesRouter);
app.use("/api/community", communityRouter);
app.use("/api/subscriptions", subscriptionsRouter);
app.use("/api/restaurants", restaurantsRouter);
app.use("/api/apps", appsRouter);
app.use("/api/home", homeRouter);
app.use("/api/search", searchRouter);
app.use("/api/images", imagesRouter);
app.use("/api/add-item", addItemRouter);
app.use("/api/card-tools", cardToolsRouter);
app.use("/api/store-items", storeItemsRouter);
app.use("/api/community-posts", communityPostsRouter); // jobs, garage sales, lost & found, town alerts
app.use("/api/ads-admin", adsAdminRouter);
app.use("/api/add-listing", addListingRouter); // dealers & agents: Vehicles, Equipment, Properties
app.use("/api/debug-collections", debugCollectionsRouter); // TEMPORARY

app.listen(PORT, () => console.log(`Store map server running on port ${PORT}`));
