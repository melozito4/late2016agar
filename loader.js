// Content script (isolated world, document_start on https://agar.io/*).
// https://agar.io/late2016 -> replaces the page with the late-2016 client bundled
// in this extension. The page stays on the agar.io origin, which the game
// servers and the 2016 core's hostname check both expect.
//
// Two traps found while testing:
// - after window.stop(), document.open() silently does nothing;
// - document.open/write from the isolated world or from a chrome-extension://
//   script doesn't take either.
// So: hide the 404 page, wait for it to load, then run document.write from an
// inline script in the page's own world.
(function () {
  "use strict";
  var path = location.pathname.replace(/\/+$/, "");

  if (path !== "/late2016") {
    // On the normal site, add a small link to the 2016 client.
    if (path === "") {
      document.addEventListener("DOMContentLoaded", function () {
        var a = document.createElement("a");
        a.href = "/late2016";
        a.textContent = "Play Late 2016";
        a.style.cssText = "position:fixed;left:8px;bottom:8px;z-index:2147483647;padding:6px 10px;" +
          "background:#5bc0de;color:#fff;font:bold 13px Ubuntu,Arial,sans-serif;border-radius:4px;text-decoration:none;";
        document.body.appendChild(a);
      });
    }
    return;
  }

  var hide = document.createElement("style");
  hide.textContent = "html{background:#fff!important}body{display:none!important}";
  (document.head || document.documentElement).appendChild(hide);

  var base = chrome.runtime.getURL("site/");
  var htmlP = fetch(base + "index.html").then(function (r) {
    if (!r.ok) throw new Error("index.html HTTP " + r.status);
    return r.text();
  });
  var loadedP = new Promise(function (res) {
    if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", res);
    else res();
  });

  Promise.all([htmlP, loadedP]).then(function (v) {
    var html = v[0].replace('<base href="">', '<base href="' + base + '">');
    var s = document.createElement("script");
    s.textContent = "document.open();document.write(" +
      JSON.stringify(html).replace(/<\//g, "<\\/") + ");document.close();";
    (document.head || document.documentElement).appendChild(s);
  }).catch(function (e) {
    hide.remove();
    document.body.textContent = "Late2016agar failed to load: " + e;
  });
})();
