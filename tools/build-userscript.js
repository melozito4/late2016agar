// Builds userscript/late2016agar.user.js from site/js/shim.js.
//   node tools/build-userscript.js [assetsBaseUrl] [updateUrl]
// assetsBaseUrl: where the site/ folder is hosted, ending in "/"
//   (e.g. https://cdn.jsdelivr.net/gh/<user>/<repo>@v0.2.0/site/).
// updateUrl: raw URL of the published .user.js (enables Tampermonkey updates).
// Without arguments, the values from userscript/config.json are used.
const fs = require("fs");
const path = require("path");

const root = path.join(__dirname, "..");
const pkg = JSON.parse(fs.readFileSync(path.join(root, "manifest.json"), "utf8"));
const cfgPath = path.join(root, "userscript", "config.json");
const cfg = fs.existsSync(cfgPath) ? JSON.parse(fs.readFileSync(cfgPath, "utf8")) : {};
const assets = process.argv[2] || cfg.assets;
const updateUrl = process.argv[3] || cfg.updateUrl || "";
if (!assets || !/\/$/.test(assets)) {
  console.error("Missing assets base URL (must end in /). Set it in userscript/config.json or pass it as the first argument.");
  process.exit(1);
}

const shim = fs.readFileSync(path.join(root, "site", "js", "shim.js"), "utf8");
if (/<\/script/i.test(shim)) throw new Error("shim.js must not contain </script");

const header = [
  "// ==UserScript==",
  "// @name         Agar.io Late 2016",
  "// @namespace    late2016agar",
  `// @version      ${pkg.version}`,
  "// @description  Play on today's agar.io servers with the late-2016 web client. Open https://agar.io/late2016",
  "// @match        https://agar.io/*",
  "// @run-at       document-start",
  "// @grant        none",
  ...(updateUrl ? [`// @updateURL    ${updateUrl}`, `// @downloadURL  ${updateUrl}`] : []),
  "// ==/UserScript==",
].join("\n");

const body = `
(function () {
  "use strict";
  // Static 2016 assets (index.html, core, Miniclip UI, images). The protocol
  // translation (SHIM) is embedded below, so fixing it only needs a script update.
  var ASSETS = ${JSON.stringify(assets)};
  var SHIM = ${JSON.stringify(shim)};

  var path = location.pathname.replace(/\\/+$/, "");
  if (path !== "/late2016") {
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

  // Same approach as the extension's loader.js: no window.stop() (it makes
  // document.open() a no-op), and document.write from an inline page script.
  var hide = document.createElement("style");
  hide.textContent = "html{background:#fff!important}body{display:none!important}";
  (document.head || document.documentElement).appendChild(hide);

  var htmlP = fetch(ASSETS + "index.html").then(function (r) {
    if (!r.ok) throw new Error("index.html HTTP " + r.status);
    return r.text();
  });
  var loadedP = new Promise(function (res) {
    if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", res);
    else res();
  });

  Promise.all([htmlP, loadedP]).then(function (v) {
    var html = v[0]
      .replace('<base href="">', '<base href="' + ASSETS + '">')
      .replace('<script src="js/shim.js"></script>', function () { return "<script>" + SHIM + "</script>"; });
    var s = document.createElement("script");
    s.textContent = "document.open();document.write(" +
      JSON.stringify(html).replace(/<\\//g, "<\\\\/") + ");document.close();";
    (document.head || document.documentElement).appendChild(s);
  }).catch(function (e) {
    hide.remove();
    document.body.textContent = "Late2016agar failed to load: " + e;
  });
})();
`;

const out = path.join(root, "userscript", "late2016agar.user.js");
fs.mkdirSync(path.dirname(out), { recursive: true });
fs.writeFileSync(out, header + "\n" + body);
console.log(`wrote ${path.relative(root, out)} (${(header.length + body.length) / 1024 | 0} KB), version ${pkg.version}, assets ${assets}`);
