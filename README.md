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
- Your own name on your cell (today's server doesn't send it; the client used to draw it), and in
  red on the leaderboard (also when the server marks you only by your player id: learned from your
  own cells only, since in parties every player's cells carry theirs). Leaderboard entries the server
  sends with an id only get the name that player's cells carry.
- The original 2016 shop (Miniclip's UI, `mc/agario.js`), logged in, fed with today's account and
  config: coins, Free Coins (hourly, with timer), Skins (Premium, Events, Veteran, Free and Owned tabs
  with today's skins and coin prices; Events groups today's seasonal tabs; Owned to equip), XP and
  mass boosts (use the ones you own, timers), all with
  the original 2016 art. If that UI can't take the user, a simpler menu drawn by the shim takes over.
- Unlimited zoom out (settings checkbox "Unlimited zoom"): scroll out as far as you like; off, the
  view stops where 2016 stopped. The server only sends what is near you, so far out the edges are empty.
- Map border (settings checkbox): the map's edges in pink, drawn by the core's own frame (right after
  it sets up the map's transform), so it moves with the map and every cell is drawn over it.
- Full map (settings checkbox, every mode): 18 more connections, no account, spectate in free
  roam, each parked over its own part of the map (3 columns x 6 rows of 4714 x 2357: a spectator is
  sent about 5000 x 2900 of the 14142 x 14142 map; with 5 rows the parts were 2828 tall and a camera
  a little off left a strip uncovered). Each one hands the core the cells of its part that your own
  connections aren't sent (outside their view rectangles; dead or spectating, around their camera),
  and only those on screen or within half a screen of it (the core draws every cell it has, on
  screen or not): the whole map on one screen when zoomed out. Turning it off takes them all away.
  Each spectator takes a seat in a party.
- Public servers (FFA, Teams, Experimental) give every connection its own copy of the map: shifted,
  mirrored (X and/or Y flipped: all four seen) and stretched a little per axis (up to ~0.9%: the
  border isn't 14142 there). Parties only shift it. So on public servers the connections other than
  the first (cell 2, the spectators) start by spectating the top player (the first one too, on the
  menu), and each one's frame is found from the food it sees: the stretch from the borders' sizes,
  then the orientation and the shift that put the most food of the same size on top of the first
  connection's (or of connections already framed) - hundreds against a dozen for the next best.
  Until then its packets are held; then what it saw so far goes through in the common frame, and the
  mouse sent to it goes back into its own. Play waits up to 4.5 s for that right after connecting.
  Measured: 681 of 681 food of cell 1 at the same place in cell 2's world, 649 of 681 in the
  spectators'. Public servers also give a player without a skin a different colour on each
  connection (its player id is the same on all): the first colour seen for a player id is the one
  every connection uses, its ejected mass included.
- Performance: the core draws every cell it is given, on screen or not, so the full map hands it only
  what's near the view (measured: ~2500 shapes a frame at normal zoom before, 48-350 fps; ~3200 fps
  after, ~1100 zoomed out). The pink border no longer wraps every point the core draws (lineTo): it
  recognises a played cell by the first point of its border polygon (on its edge) and its colour (the
  cell's own x0.9, the 2016 border), with "No colors" by the place only.
- Keybinds (settings, click a button and press a key): Macro W (feeds as soon as it's pressed and
  ~40 a second while held, default E), Double split (2 splits, default R) and Quad split (4 splits, default T), one server tick
  (40 ms) apart so every split lands. Respawn (default Q, only while a cell of yours is alive, so Q
  still works when spectating): a new connection to the same server (and party) and straight back
  in with the same nick; with multibox, the second cell comes back too if it was alive.
- Multibox, every mode (settings: "Multibox" and the second cell's account: guest, Facebook or
  Google, not the same as the first cell's): a second cell on a second connection to the same server
  (and party). On public servers Tab only spawns it once its frame is found (see above).
  Play spawns the first cell; Tab ("Switch cell") spawns the second (or a dead one) and gives it the
  mouse, splits and feeds (a split keybind stays with the cell that had the mouse when the key was
  pressed, even if you switch during a quad split); the cells you're controlling get a pink border (the cell's own border, recoloured as the core draws it); the other keeps heading for the last point the mouse gave it. Both cells
  and what each one sees are on screen together (zoom out to see both fields of view; the camera
  sits between them). Today's server gives every connection its own map offset and its own cell
  ids: both connections are put in one frame (centred on the map's middle) and a cell both see is
  matched by place and size at the same server tick, so it's drawn once, from one connection (a
  fast cell, like a split, that shows up under two ids is merged into one; our own cells keep
  theirs). When the played cell dies and
  the other lives, play goes on with the other; the menu comes up only when both are dead.
  Both names are pink on the leaderboard. Next to the menu (coins, shop, free coins of the first
  cell's account) a second column, with the same 2016 look, shows the second cell's account:
  picture, name, level, XP, coins, Free Coins, Shop, skin and boosts. Its Shop, skin and boost
  buttons open the original 2016 shop for that account (the UI is given that account while its shop
  is open, and the first one back when it closes). A piece of ours that was eaten never comes back
  from a late update of the other connection, a piece that stops while the rest of its cell moves
  is taken out (back as soon as it moves), and the cells the core's camera follows are checked in
  its memory: one that isn't a live cell of ours leaves within a second (with `?late_debug=1` the
  console logs each one as "multibox: ghost").
- Skin borders in the skin's colour (today's config writes it as 0xRRGGBBAA).
- Graphics: an "Ultra" quality in the settings (the game drawn at 2x, at least, and scaled down:
  smoother edges and text). The default is Retina (the screen's own resolution).
- Uncapped frame rate by default (measured on a fast PC: ~1900 fps spectating, ~3000 playing, with the 240 Hz screen still
  getting all its frames), with a small FPS counter in the top left corner. The settings, under the
  quality menu, also have 240, 500 and "screen (vsync)". The screen shows at most its refresh rate;
  more frames only mean the frame it shows is newer. The game draws into a canvas off screen
  that is copied to the visible one once per refresh, and cells are drawn with at most 100 points.
- Server list (the panel under the menu, where the ad was): every server of the region and mode, found
  by asking today's master for a server a few times, each with its top 3 players (a short look at one
  server at a time). Click one to play there; it stays your server (after a death too) until you change
  region or mode. Refresh scans again.

## Known limits

- Animated skins (spine) are drawn with their first stage, still: the 2016 core can't animate them.
  The frame is cut from the skin's spine image (the idle animation's file in today's config; stage 1
  is the 512x512 square at the top left in all 64 of today's files).
- Buying skins and boosts with coins goes through the original shop, but hasn't been tried against
  today's server yet. Coins for real money are off (the coins screen is empty): the 2016 payment flow
  can't be checked against today's backend.
- Offerwall, video and survey coins (the extra Free Coins buttons) don't work.
- Today's promotions (popups with offers) are off, for the same reason as the coins screen. So the
  shop shows every skin that has a coin price all the time; buying one whose promotion isn't running
  today may be refused by the server.
- Skins with no coin price (offer bundles, event rewards) and animated skins only show under Owned.
- Facebook login: on some accounts today's server refuses it ("not authorized by realm"); the cell then
  plays as a guest (no retry loop) and the status says so.
- One login per account: if the same account logs in on another tab, this one becomes a guest
  ("Logged in on another tab") instead of both tabs kicking each other forever.
- Captcha: if the server ever rejects the session, the client can't show it.
- Battle Royale isn't in the 2016 client.

The Miniclip Terms forbid unofficial clients: using this can get the account banned.

## Layout

- `site/`: the 2016 client (Wayback snapshot), with:
  - `js/shim.js`: protocol translation and everything listed above (see `PROTOCOL.md`).
  - `agario.core.js`: the original 2016 core, patched: `var c=window.Module=...`; cell polygons capped at 100
    points; the per-frame zoom clamp (`if(zoom<1) zoom=1`) skipped when `window.__lateZoomUnlimited` is
    set (asked through a new entry, 56, in the core's JS function table).
  - `main_out.js`: the 2016 page script, without its https→http redirect and with a relative image path.
  - `index.html`, `environment.js`, `css/master.css`: point at the shim, Facebook SDK over https,
    footer mode links that stay on this page.
  - `fonts/glyphicons-social-*` (Wayback) and `mc/fonts/Oxygen*` (Google Fonts, OFL): missing from the snapshot.
  - `mc/img`, `mc/core-assets`, `mc/particle` and `mc/atlas`: the 2016 Miniclip UI art from the Wayback
    Machine (the atlas png and xml from the same capture, 2016-11-11, so the sprite rectangles match).
  - `mc/agario.js`: the 2016 Miniclip UI with these patches: config errors are also logged to the
    console; an "Ultra" quality (canvas scale at least 2); the Free Coins window no longer stays on "Processing transaction..." (it only started
    listening for the reply after its opening animation, so a fast reply was lost, and it waited
    forever when the client thought the bonus wasn't ready, a bug today's site still has); the shop
    calls `window.__lateShop(open)` when it opens and closes (multibox: the second account's shop).
- `loader.js` + `manifest.json`: the Chrome extension.
- `userscript/`: Tampermonkey script (generated) and its `config.json`.
- `tools/build-userscript.js`: builds the userscript from `shim.js`.
- `test/`: `node --test test/translator.test.js` (real frames captured from the official client) and
  `node --test test/multibox.sim.test.js` (two simulated connections feeding a model of the 2016 core).

The loader (extension or userscript) hides agar.io's 404 page at `/late2016` and writes the 2016
`index.html` with an inline script. No `window.stop()`: after it, `document.open()` does nothing.

## Tampermonkey

Install: open `https://raw.githubusercontent.com/melozito4/late2016agar/main/userscript/late2016agar.user.js`,
then go to `https://agar.io/late2016`.

Always up to date: on every load (F5) the userscript reads `userscript/config.json` on the `main`
branch (GitHub caches it for up to 5 minutes) and, when it names another release than the one the
script carries, plays that release (its `shim.js` and files from jsDelivr). If GitHub doesn't answer
within 2.5 s, it plays the release it carries. Tampermonkey only needs to update the script itself
when the loader changes (through `@updateURL`).

Releasing an update: bump `version` in `manifest.json` (and `CFG.version` in `shim.js`), put the new
tag in `assets` in `config.json`, `node tools/build-userscript.js`, commit, tag (`vX.Y.Z`) and push
`main` and the tag. jsDelivr caches tags permanently, so each version points at its own files.

If the extension is also installed, disable one of the two: both act on `agar.io/late2016`.

## Chrome extension (developer mode)

1. In Chrome, open `chrome://extensions` and turn on **Developer mode**.
2. **Load unpacked** and pick this folder.
3. Open `https://agar.io/late2016`.

## Debug options (URL parameters)

- `?late_debug=1`: logs findServer, connect, login and per-connection packet stats to the console.
- `?late_gates=1`: forces the two core flags the earlier offline port needed.
- `?late_fps=N`: frame rate for this visit (0 = in step with the screen, 100000 = uncapped).
