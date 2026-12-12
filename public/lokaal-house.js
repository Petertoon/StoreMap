/* lokaal-house.js — fills empty ad spots with your own pictures ("house ads")
   Pictures come from the "Lokaal Images" CMS collection via /api/images (Kind = Ad).
   Each page keeps its "Advertise here" link as a small pill on the picture, so businesses can still buy the spot.
   When a paid ad is running, the page shows that instead and this script leaves it alone.
   Add to a page:  <script src="/lokaal-house.js" defer></script>                                      */
(function () {
  var SPOTS = ".ad.empty, .ad.house, .house, #hero .hero:not(.ad)";
  var page = (location.pathname.replace(/^\/+|\.html$|\/+$/g, "") || "home").toLowerCase();
  if (page === "index") page = "home";
  var pics = null, timers = [];

  var css = document.createElement("style");
  css.textContent =
    ".lkh-on{position:relative!important;display:block!important;padding:0!important;overflow:hidden!important;aspect-ratio:12/5!important;background:#1a1d22!important;border:0!important;cursor:pointer;text-decoration:none!important}" +
    ".lkh-on img.lkh-img{position:absolute;inset:0;width:100%;height:100%;object-fit:cover;transition:opacity .4s}" +
    ".lkh-on .lkh-pill{position:absolute;right:10px;bottom:10px;background:#fffffff0;color:#1a1d22;font:800 12px/1 system-ui,sans-serif;padding:7px 11px;border-radius:999px;box-shadow:0 2px 8px #0004}" +
    ".lkh-on .lkh-dots{position:absolute;left:12px;bottom:12px;display:flex;gap:5px}.lkh-on .lkh-dots i{width:7px;height:7px;border-radius:50%;background:#fff8}.lkh-on .lkh-dots i.on{background:#fff}";
  document.head.appendChild(css);

  function load(cb) {
    try {
      var c = JSON.parse(sessionStorage.getItem("lokaalImages") || "null");
      if (c && Date.now() - c.at < 5 * 60 * 1000) return cb(c.data);
    } catch (e) {}
    fetch("/api/images").then(function (r) { return r.json(); }).then(function (d) {
      try { sessionStorage.setItem("lokaalImages", JSON.stringify({ at: Date.now(), data: d })); } catch (e) {}
      cb(d);
    }).catch(function () { cb({}); });
  }
  function listFor() {
    var a = (pics && pics.ads) || {};
    return [].concat(a[page] || [], a.all || []);
  }
  function fill(el) {
    var list = listFor();
    if (!list.length || el.querySelector(".lkh-img")) return;
    var href = el.getAttribute("href"), click = el.onclick, label = "Advertise here ›";
    el.classList.add("lkh-on");
    el.innerHTML = '<img class="lkh-img" alt="">' + ((href || click) ? '<span class="lkh-pill">' + label + "</span>" : "") +
      (list.length > 1 ? '<span class="lkh-dots">' + list.map(function () { return "<i></i>"; }).join("") + "</span>" : "");
    var img = el.querySelector(".lkh-img"), dots = el.querySelectorAll(".lkh-dots i"), i = Math.floor(Math.random() * list.length);
    function show() { img.src = list[i].image; img.alt = list[i].title || ""; for (var k = 0; k < dots.length; k++) dots[k].className = k === i ? "on" : ""; }
    show();
    if (list.length > 1) timers.push(setInterval(function () { if (!document.body.contains(img)) return; i = (i + 1) % list.length; show(); }, 8000));
    el.onclick = function (e) {
      e.preventDefault(); e.stopPropagation();
      if (e.target.closest && e.target.closest(".lkh-pill")) {
        if (href) window.open(href, /^tel:|^mailto:/.test(href) ? "_self" : "_blank");
        else if (click) click.call(el, e);
        return;
      }
      var link = list[i].link;
      if (link) window.open(link, /^\//.test(link) ? "_self" : "_blank");
    };
  }
  function scan() { if (!pics) return; var els = document.querySelectorAll(SPOTS); for (var n = 0; n < els.length; n++) fill(els[n]); }

  load(function (d) {
    pics = d || {};
    if (!listFor().length) return; // nothing for this page yet: leave the normal "Advertise" boxes
    scan();
    var pending = false;
    new MutationObserver(function () {
      if (pending) return; pending = true;
      setTimeout(function () { pending = false; scan(); }, 60);
    }).observe(document.body, { childList: true, subtree: true });
  });
})();

/* "‹ Home" bar: shows at the top of a page when you came from the home page (search result or tile),
   so you are never stuck on a page. It returns to the home page with your search still filled in. */
(function () {
  var page = (location.pathname.replace(/^\/+|\.html$|\/+$/g, "") || "home").toLowerCase();
  if (page === "home" || page === "index") return;
  var home = null;
  try { home = sessionStorage.getItem("lokaalHome"); } catch (e) {}
  if (!home && !/[?&]from=home\b/.test(location.search)) return;
  home = home || "/home";
  var css = document.createElement("style");
  css.textContent =
    ".lk-back{position:sticky;top:0;z-index:50;display:flex;align-items:center;gap:8px;max-width:640px;margin:0 auto;padding:8px 12px 4px;background:#f7f6f2}" +
    ".lk-back a{display:inline-flex;align-items:center;gap:6px;background:#1a1d22;color:#fff;text-decoration:none;font:800 15px/1 -apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;padding:10px 16px 10px 12px;border-radius:999px;box-shadow:0 2px 10px #0002}" +
    ".lk-back a svg{color:#8bc34a}";
  document.head.appendChild(css);
  function add() {
    if (document.querySelector(".lk-back")) return;
    var bar = document.createElement("div");
    bar.className = "lk-back";
    bar.innerHTML = '<a href="' + home.replace(/"/g, "&quot;") + '"><svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><path d="M15 18l-6-6 6-6"/></svg>Home</a>';
    document.body.insertBefore(bar, document.body.firstChild);
  }
  if (document.body) add(); else document.addEventListener("DOMContentLoaded", add);
})();

/* ---------- Website mode: a top menu like the app's tabs, for computers and phone browsers ----------
   Shows when the pages are opened as a website (your own web address, or any address with ?web=1 once),
   and stays hidden inside the Lokaal phone app (which has its own tabs) and inside Wix embeds. */
(function () {
  var APP_HOST = "storemap-2g9i.onrender.com";   // the address the phone app uses
  var TABS = [
    ["home", "Home", "/home"], ["restaurants", "Restaurants", "/restaurants"], ["stores", "Stores", "/stores"],
    ["bizcards", "Biz Cards", "/bizcards"], ["community", "Community", "/community"], ["exchange", "Exchange", "/exchange"],
    ["vehicles", "Vehicles", "/vehicles"], ["equipment", "Equipment", "/equipment"], ["properties", "Properties", "/properties"], ["apps", "Apps & Tools", "/apps"]
  ];
  var inFrame = false; try { inFrame = window.top !== window.self; } catch (e) { inFrame = true; }
  if (inFrame) return;
  var forced = /[?&]web=1\b/.test(location.search);
  if (forced) { try { sessionStorage.setItem("lokaalWeb", "1"); } catch (e) {} }
  var web = forced || location.hostname !== APP_HOST;
  try { if (sessionStorage.getItem("lokaalWeb") === "1") web = true; } catch (e) {}
  if (!web) return;
  var page = (location.pathname.replace(/^\/+|\.html$|\/+$/g, "") || "home").toLowerCase();
  if (page === "index") page = "home";

  var F = "-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif";
  var css = document.createElement("style");
  css.textContent =
    "body.lk-web{padding-top:0!important}" +
    ".lk-nav{position:sticky;top:0;z-index:45;background:#1a1d22;box-shadow:0 2px 12px #0003;width:100vw;margin:0 0 12px calc(50% - 50vw);box-sizing:border-box;padding:0;border:0;border-radius:0}" +
    ".lk-nav:before,.lk-nav:after,.lk-nav *:before,.lk-nav *:after{display:none!important}" +
    ".lk-in{max-width:1040px;margin:0 auto;display:flex;align-items:center;gap:12px;padding:0 14px;height:54px;box-sizing:border-box}" +
    ".lk-brand{display:flex;align-items:center;gap:8px;color:#fff!important;text-decoration:none;font:800 19px/1 " + F + ";flex:0 0 auto;background:none!important;padding:0!important}" +
    ".lk-brand img{width:34px;height:34px;border-radius:9px;background:#fff;object-fit:contain;display:block}" +
    ".lk-tabs{display:flex;gap:0;overflow-x:auto;scrollbar-width:none;flex:1;min-width:0;height:100%}" +
    ".lk-tabs::-webkit-scrollbar{display:none}" +
    ".lk-tab{flex:0 0 auto;display:flex;align-items:center;color:#c9cec6!important;text-decoration:none;font:700 14px/1 " + F + ";padding:3px 10px 0;border-bottom:3px solid transparent;white-space:nowrap;background:none!important}" +
    ".lk-tab:hover{color:#fff!important}" +
    ".lk-tab.on{color:#8bc34a!important;border-bottom-color:#8bc34a}" +
    ".lk-back{display:none!important}" +
    "@media (max-width:700px){.lk-brand span{display:none}}" +
    // computer screens: use more of the width, keep pictures a sensible height, open listings as a centered window
    "@media (min-width:900px){" +
      "body.lk-web .wrap{max-width:980px!important}" +
      "body.lk-web .screen{max-width:980px;margin-left:auto;margin-right:auto}" +
      "body.lk-web>.brand,body.lk-web>.banner{max-width:956px;margin-left:auto!important;margin-right:auto!important;box-sizing:border-box}" +
      "body.lk-web .tiles{grid-template-columns:repeat(4,1fr)!important}" +
      "body.lk-web .cuts,body.lk-web .owner-row{grid-template-columns:repeat(3,1fr)!important}" +
      "body.lk-web .ad,body.lk-web .lkh-on,body.lk-web .house,body.lk-web .hero{aspect-ratio:auto!important;height:240px!important;max-height:240px}" +
      "body.lk-web .ad img,body.lk-web .hero img{object-fit:cover}" +
      "body.lk-web .pop{align-items:center!important}" +
      "body.lk-web .pop .sheet{border-radius:22px!important;max-height:88vh!important}" +
    "}";
  document.head.appendChild(css);
  function add() {
    if (document.querySelector(".lk-nav")) return;
    document.body.classList.add("lk-web");
    var nav = document.createElement("div");
    nav.className = "lk-nav";
    nav.innerHTML = '<div class="lk-in"><a class="lk-brand" href="/home"><img src="/home-logo.jpg" alt=""><span>Lokaal</span></a><div class="lk-tabs">' +
      TABS.map(function (t) { return '<a class="lk-tab' + (t[0] === page ? ' on' : '') + '" href="' + t[2] + '">' + t[1] + '</a>'; }).join("") + '</div></div>';
    document.body.insertBefore(nav, document.body.firstChild);
    var on = nav.querySelector(".lk-tab.on"), tabs = nav.querySelector(".lk-tabs");
    if (on && tabs && on.offsetLeft + on.offsetWidth > tabs.clientWidth) tabs.scrollLeft = on.offsetLeft - 40;
  }
  if (document.body) add(); else document.addEventListener("DOMContentLoaded", add);
})();

/* "Need it delivered?" — Lokaal Delivery (its own site, lokaal-delivery.onrender.com).
   Pages call  lkDeliver({ type, pickup, name, town })  to get the link (opens inside the app with a Back button):
     type: food | small | large | trailer     pickup: the business address     name: business     town: their town
   The delivery page reads those from its address bar and fills in the form.                                   */
(function () {
  var DELIVERY = "https://lokaal-delivery.onrender.com/";
  window.lkDeliver = function (o) {
    o = o || {};
    var q = [];
    ["type", "pickup", "name", "town"].forEach(function (k) { if (o[k]) q.push(k + "=" + encodeURIComponent(String(o[k]).slice(0, 200))); });
    q.push("from=lokaal");
    return "/view?u=" + encodeURIComponent(DELIVERY + "?" + q.join("&"));
  };
  // Which towns are taking deliveries (turned on/off in the delivery admin, "On / Off" tab).
  // Until the list arrives the button shows; a town that's off or not served gets no button.
  var service = null;
  try { var c = JSON.parse(sessionStorage.getItem("lkDelivery") || "null"); if (c && Date.now() - c.at < 120000) service = c.data; } catch (e) {}
  if (!service && window.fetch) fetch(DELIVERY + "api/service").then(function (r) { return r.ok ? r.json() : null; }).then(function (d) {
    if (!d) return; service = d;
    try { sessionStorage.setItem("lkDelivery", JSON.stringify({ at: Date.now(), data: d })); } catch (e) {}
  }).catch(function () {});
  var nk = function (s) { return String(s || "").toLowerCase().replace(/[^a-z0-9]/g, ""); };
  window.lkDeliveryOn = function (town) {
    if (!service) return true;
    if (service.pausedAll) return false;
    if (!town) return (service.towns || []).some(function (t) { return t.on; });
    var t = (service.towns || []).filter(function (x) { return nk(x.name) === nk(town); })[0];
    return !!(t && t.on);
  };
  // the button the pages put in their detail pop-ups
  window.lkDeliverBtn = function (o, label) {
    if (!window.lkDeliveryOn((o || {}).town)) return "";
    var esc = function (s) { return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) { return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]; }); };
    return '<a class="lk-dlv" href="' + esc(window.lkDeliver(o)) + '"><span>🚚</span><b>' + esc(label || "Need it delivered?") + '</b><small>Instant price</small></a>';
  };
  var css = document.createElement("style");
  css.textContent =
    ".lk-dlv{display:flex!important;align-items:center;gap:10px;margin:12px 0 0;padding:11px 14px;border-radius:14px;background:#1a1d22;color:#fff!important;text-decoration:none!important;font-family:inherit}" +
    ".lk-dlv span{font-size:20px}.lk-dlv b{flex:1;font-size:15px;font-weight:800;color:#fff!important}" +
    ".lk-dlv small{font-size:12px;font-weight:800;color:#1a1d22;background:#8bc34a;padding:5px 9px;border-radius:999px}";
  document.head.appendChild(css);
})();
