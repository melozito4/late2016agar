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

// config.json on the main branch (next to the published script) says which release is current
const latestUrl = updateUrl ? updateUrl.replace(/[^/]+$/, "config.json") : "";
// raw.githubusercontent.com keeps main's files cached for minutes (and ignores query strings), so
// the script first asks the GitHub API for main's newest commit and reads config.json at that commit
const repoMatch = /^https:\/\/raw\.githubusercontent\.com\/([^/]+)\/([^/]+)\/([^/]+)\/(.+)\/[^/]+$/.exec(updateUrl);
const shaUrl = repoMatch ? `https://api.github.com/repos/${repoMatch[1]}/${repoMatch[2]}/commits/${repoMatch[3]}` : "";
const atShaUrl = repoMatch ? `https://raw.githubusercontent.com/${repoMatch[1]}/${repoMatch[2]}/{sha}/${repoMatch[4]}/config.json` : "";
const assetsPattern = "^https://cdn\\.jsdelivr\\.net/gh/melozito4/late2016agar@v[0-9.]+/site/$";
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
  // Always the latest release, on every load (F5): config.json on the main branch names the
  // release's files on jsDelivr. When it names another release than the one this script carries,
  // that release's shim.js and files are used; if it can't be read in time, the ones above.
  var LATEST = ${JSON.stringify(latestUrl)};
  // main's newest commit (GitHub API, not cached; 60 requests an hour per IP) and config.json at it
  var SHA_URL = ${JSON.stringify(shaUrl)}, AT_SHA = ${JSON.stringify(atShaUrl)};
  var ASSETS_RE = ${JSON.stringify(assetsPattern)};

  var path = location.pathname.replace(/\\/+$/, "");
  if (path !== "/late2016") {
    // agar.io (and party links agar.io/#CODE) open straight in the 2016 client;
    // agar.io/?modern keeps today's site.
    if (path === "" && !/[?&]modern(=|&|$)/.test(location.search)) {
      // today's site puts the game mode in the hash (#ffa, #teams…): only party codes are kept
      var hash = /^#(ffa|teams|experimental|battleroyale|party)$/i.test(location.hash) ? "" : location.hash;
      location.replace("/late2016" + location.search + hash);
    }
    return;
  }

  // Same approach as the extension's loader.js: no window.stop() (it makes
  // document.open() a no-op), and document.write from an inline page script.
  var hide = document.createElement("style");
  hide.textContent = "html{background:#fff!important}body{display:none!important}";
  (document.head || document.documentElement).appendChild(hide);

  function text(url) {
    return fetch(url).then(function (r) { if (!r.ok) throw new Error(url + " HTTP " + r.status); return r.text(); });
  }
  function within(ms, p) {
    return Promise.race([p, new Promise(function (res, rej) { setTimeout(function () { rej(new Error("timeout")); }, ms); })]);
  }
  function json(url, opts) { return fetch(url, opts).then(function (r) { if (!r.ok) throw new Error(url + " HTTP " + r.status); return r.json(); }); }
  // config.json at main's newest commit; if the API can't answer (offline, rate limit), main's copy
  function latestConfig() {
    var viaSha = !SHA_URL ? Promise.reject(new Error("no repo")) :
      within(2000, fetch(SHA_URL, { cache: "no-store", headers: { Accept: "application/vnd.github.sha" } })
        .then(function (r) { if (!r.ok) throw new Error("GitHub API HTTP " + r.status); return r.text(); })
        .then(function (sha) {
          sha = sha.trim();
          if (!/^[0-9a-f]{40}$/.test(sha)) throw new Error("bad sha");
          return json(AT_SHA.replace("{sha}", sha), { cache: "no-store" });
        }));
    return viaSha.catch(function (e) {
      console.warn("[late2016] newest commit not read (" + e.message + "), using main's cached config.json");
      return within(2500, json(LATEST + "?t=" + Date.now(), { cache: "no-store" }));
    });
  }
  var latestP = !LATEST ? Promise.resolve(null) :
    latestConfig()
      .then(function (j) {
        var a = j && j.assets;
        if (!a || a === ASSETS || !new RegExp(ASSETS_RE).test(a)) return null;
        return within(4000, text(a + "js/shim.js")).then(function (shim) {
          if (shim.toLowerCase().indexOf("</" + "script") >= 0) throw new Error("bad shim");
          return { assets: a, shim: shim };
        });
      })
      .catch(function (e) { console.warn("[late2016] latest release not loaded, using this script's", e); return null; });
  var htmlP = latestP.then(function (l) {
    var use = l || { assets: ASSETS, shim: SHIM };
    return text(use.assets + "index.html").then(function (h) { return { use: use, html: h }; });
  });
  var loadedP = new Promise(function (res) {
    if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", res);
    else res();
  });

  Promise.all([htmlP, loadedP]).then(function (v) {
    var use = v[0].use;
    var html = v[0].html
      .replace('<base href="">', '<base href="' + use.assets + '">')
      .replace('<script src="js/shim.js"></script>', function () { return "<script>" + use.shim + "</script>"; });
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
