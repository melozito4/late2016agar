# Agar.io Late 2016

Runs the late-2016 agar.io web client on today's official servers, as a Tampermonkey
userscript or a Chrome extension (Manifest V3).

## What works

- Opening agar.io goes straight to the 2016 client (party links `agar.io/#CODE` too).
  `agar.io/?modern` (also in the footer: "Modern agar.io") keeps today's site.
- Playing FFA, Teams, Experimental and spectating, on every region.
- Player counts per region in the region list (`/info` from today's master).
- Party: create (code + `agar.io/#CODE` link), join with a code or link, leave back to FFA.
  Codes are today's, so friends on the normal agar.io can join the same party.
- Login with Facebook or Google: name, level, XP bar and avatar; the server applies the
  account's equipped skin, XP and stats. Stays logged in across reloads.
- Skins: every skin from today's shop, custom skins and the free name skins (e.g. `poland`).
- Your own name on your cell (today's server doesn't send it; the client used to draw it).
- The 2016 left menu, logged in: coins, Free Coins (hourly, with timer), the skin button with your
  skin, Shop/skins (equip any skin you own), XP/mass boosts (start the ones you own, timers),
  and your stats when you click your profile.
- Skin borders in the skin's colour (today's config writes it as 0xRRGGBBAA).

## Known limits

- Animated skins (spine) are drawn as a plain cell: the 2016 core can't animate them.
- No buying: the shop lists what you own (skins, boosts). Purchases with coins or money aren't there.
- One login per account: if the same account logs in on another tab, this one becomes a guest
  ("Logged in on another tab") instead of both tabs kicking each other forever.
- Captcha: if the server ever rejects the session, the client can't show it.
- Battle Royale isn't in the 2016 client.

The Miniclip Terms forbid unofficial clients: using this can get the account banned.

## Layout

- `site/`: the 2016 client (Wayback snapshot), with:
  - `js/shim.js`: protocol translation and everything listed above (see `PROTOCOL.md`).
  - `agario.core.js`: the original 2016 core with one patch (`var c=window.Module=...`).
  - `main_out.js`: the 2016 page script, without its https→http redirect and with a relative image path.
  - `index.html`, `environment.js`, `css/master.css`: point at the shim, Facebook SDK over https,
    footer mode links that stay on this page.
  - `fonts/glyphicons-social-*` (Wayback) and `mc/fonts/Oxygen*` (Google Fonts, OFL): missing from the snapshot.
- `loader.js` + `manifest.json`: the Chrome extension.
- `userscript/`: Tampermonkey script (generated) and its `config.json`.
- `tools/build-userscript.js`: builds the userscript from `shim.js`.
- `test/`: `node --test test/translator.test.js`, using real frames captured from the official client.

The loader (extension or userscript) hides agar.io's 404 page at `/late2016` and writes the 2016
`index.html` with an inline script. No `window.stop()`: after it, `document.open()` does nothing.

## Tampermonkey

Install: open `https://raw.githubusercontent.com/melozito4/late2016agar/main/userscript/late2016agar.user.js`,
then go to `https://agar.io/late2016`.

The userscript carries `shim.js`; the static files come from jsDelivr at the tag in `userscript/config.json`.

Releasing an update:
- **Shim change only:** bump `version` in `manifest.json`, `node tools/build-userscript.js`, commit and push.
  Tampermonkey picks up the new version through `@updateURL`.
- **Change to the files in `site/`:** also create a new tag, put it in `assets` in `config.json`
  and rebuild. jsDelivr caches tags permanently, so each version points at its own files.

If the extension is also installed, disable one of the two: both act on `agar.io/late2016`.

## Chrome extension (developer mode)

1. In Chrome, open `chrome://extensions` and turn on **Developer mode**.
2. **Load unpacked** and pick this folder.
3. Open `https://agar.io/late2016`.

## Debug options (URL parameters)

- `?late_debug=1`: logs findServer, connect, login and per-connection packet stats to the console.
- `?late_gates=1`: forces the two core flags the earlier offline port needed.
