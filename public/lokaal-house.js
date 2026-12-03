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
