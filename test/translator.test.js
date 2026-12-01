// node --test test/
// Fixtures are real frames captured from the official client on 2026-11-30.
const test = require("node:test");
const assert = require("node:assert");
const L = require("../site/js/shim.js");

const hex = (h) => Uint8Array.from(h.match(/../g), (x) => parseInt(x, 16));
const toHex = (u) => Buffer.from(u).toString("hex");
const VER = "32352e352e342d382d67343736373863383500"; // "25.5.4-8-g47678c85\0"

test("handshake matches the official client", () => {
  const [a, b] = L.Translator.handshake();
  assert.strictEqual(toHex(a), "fe17000000");
  assert.strictEqual(toHex(b), "ff9979000000000000");
});

test("findServer body matches the official client", () => {
  assert.strictEqual(toHex(L.findServerBody("EU-London", ":ffa")), "0a110a0945552d4c6f6e646f6e12043a666661");
  assert.strictEqual(toHex(L.findServerBody("EU-London", ":battleroyale")), "0a1a0a0945552d4c6f6e646f6e120d3a626174746c65726f79616c65");
  assert.deepStrictEqual(L.splitRegionMode("EU-London"), { region: "EU-London", mode: ":ffa" });
  assert.deepStrictEqual(L.splitRegionMode("US-Atlanta:teams"), { region: "US-Atlanta", mode: ":teams" });
});

test("keys: outgoing mouse packets encrypt exactly like the official client", () => {
  const t = new L.Translator("web-arenas-live-v25-0.agario.miniclippt.com/eu-west-2/35-176-112-75");
  // core 2016 mouse before the key arrives: queued
  let r = t.fromCore(hex("10c10b0000c3f2ffff00000000"));
  assert.strictEqual(r.toServer.length, 0);
  r = t.fromServer(hex("f1cac16c4d" + VER));
  assert.strictEqual(r.toCore.length, 0);
  assert.strictEqual(t.serverVersion, "25.5.4-8-g47678c85");
  assert.deepStrictEqual(r.toServer.map(toHex), ["cb568340db547abf245d492c96"]);
  r = t.fromCore(hex("10920a0000faf1ffff00000000"));
  assert.deepStrictEqual(r.toServer.map(toHex), ["1da515550dcdeeaaf2fdde3940"]);
});

test("incoming: LZ4 cell update is decrypted, unpacked and passed to the core", () => {
  const t = new L.Translator("web-arenas-live-v25-0.agario.miniclippt.com/eu-west-2/35-176-112-75");
  t.fromServer(hex("f1cac16c4d" + VER));
  const r = t.fromServer(hex("acb16c4d53287c4d53b86c4d53b86c"));
  assert.deepStrictEqual(r.toCore.map(toHex), ["100000000000000000"]);
  const r2 = t.fromServer(hex("a19e854038")); // 242: dropped
  assert.strictEqual(r2.toCore.length, 0);
});

test("ping is answered with the same payload, not forwarded", () => {
  const t = new L.Translator("x/y");
  t.fromServer(hex("f100000000" + VER));
  const enc = t.inKey;
  const ping = L.xorInPlace(hex("e29b92"), enc);
  const outKeyBefore = t.outKey;
  const r = t.fromServer(ping);
  assert.strictEqual(r.toCore.length, 0);
  assert.strictEqual(r.toServer.length, 1);
  assert.strictEqual(toHex(L.xorInPlace(r.toServer[0], outKeyBefore)), "e39b92");
});

test("spawned Teams session: every captured frame translates without errors", () => {
  const t = new L.Translator("web-arenas-live-v25-0.agario.miniclippt.com/eu-west-2/18-175-58-118");
  t.fromServer(hex("f1e4c1921e" + VER));
  const frames = require("./fixture-teams.json");
  const toCore = [];
  for (const f of frames) toCore.push(...t.fromServer(hex(f)).toCore);
  assert.ok(t.stats.in[16] > 20, "cell updates seen");
  assert.ok(toCore.length > 20);
  // every cell update forwarded to the core must parse cleanly with the 2016 layout
  for (const p of toCore.filter((p) => p[0] === 16)) assertParses2016(p);
  const lb = toCore.filter((p) => p[0] === 49);
  for (const p of lb) assertLeaderboard49(p);
});

test("ext&0x04 cells lose their 4 trailing bytes", () => {
  // eat=0; cell 7: x=1,y=2,size=30, flags 0x80|0x08, ext 0x04, name "ab", extra 4 bytes; end; remove 0
  const pkt = hex("10" + "0000" + "07000000" + "01000000" + "02000000" + "1e00" + "88" + "04" + "616200" + "deadbeef" + "00000000" + "0000");
  const t = new L.Translator("x/y");
  t.ready = true; // plaintext path for the unit test
  const out = t._cells(pkt);
  assert.strictEqual(toHex(out), "10" + "0000" + "07000000" + "01000000" + "02000000" + "1e00" + "88" + "00" + "616200" + "00000000" + "0000");
  assertParses2016(out);
});

test("leaderboard 53 becomes 49 with cached names", () => {
  const t = new L.Translator("x/y");
  t.nick = "me";
  t.ownIds = [42];
  const a = t._leaderboard(hex("35" + "06" + "416c6900" + "05000000" + "04" + "09000000" + "08"));
  assert.strictEqual(toHex(a), "31" + "03000000" + "00000000" + "416c6900" + "00000000" + "00" + "01000000" + "6d6500"); // us: red (bit 0)
  const b = t._leaderboard(hex("35" + "04" + "05000000"));
  assert.strictEqual(toHex(b), "31" + "01000000" + "00000000" + "416c6900");
});

test("protobuf: encode/decode round trip, nested and large varints", () => {
  const b = L.pbEncode([[1, "v", 300], [2, "s", "héllo"], [3, "m", [[1, "v", 4294967295]]], [4, "v", 0]]);
  const d = L.pbDecode(b);
  assert.strictEqual(d[1][0], 300);
  assert.strictEqual(Buffer.from(d[2][0]).toString("utf8"), "héllo");
  assert.strictEqual(L.pbDecode(d[3][0])[1][0], 4294967295);
  assert.strictEqual(d[4][0], 0);
  assert.throws(() => L.pbDecode(new Uint8Array([0x0a, 5, 1])));
});

test("bouncer bodies match what today's master accepted (findServer / getToken)", () => {
  assert.strictEqual(toHex(L.bouncerBody("EU-London", ":ffa")), "0a110a0945552d4c6f6e646f6e12043a666661");
  // getToken body that returned status ok in the live test
  assert.strictEqual(toHex(L.bouncerBody("EU-London", ":party", "89HGXU")),
    "0a130a0945552d4c6f6e646f6e12063a7061727479" + "1a08" + "0a06" + Buffer.from("89HGXU").toString("hex"));
  // createToken: region carries the mode, gamemode empty
  assert.strictEqual(toHex(L.bouncerBody("EU-London:party", "")), "0a130a0f45552d4c6f6e646f6e3a70617274791200");
});

test("login request follows today's schema (Envelope > Req type 10 > Login_request)", () => {
  const env = L.pbDecode(L.Account.loginRequest("google", "tok123"));
  assert.strictEqual(env[1][0], 1); // uncompressed
  const req = L.pbDecode(env[2][0]);
  assert.strictEqual(req[1][0], 10);
  const lr = L.pbDecode(req[10][0]);
  assert.strictEqual(lr[1][0], 4); // realm Google
  const dev = L.pbDecode(lr[2][0]);
  assert.strictEqual(dev[1][0], 5);
  assert.strictEqual(Buffer.from(dev[2][0]).toString(), "3.11.29");
  assert.strictEqual(Buffer.from(L.pbDecode(lr[3][0])[1][0]).toString(), "tok123");
  assert.strictEqual(L.pbDecode(L.pbDecode(L.Account.loginRequest("facebook", "x"))[2][0])[10] && L.pbDecode(L.pbDecode(L.pbDecode(L.Account.loginRequest("facebook", "x"))[2][0])[10][0])[1][0], 2);
});

test("login response: user info is read from field 7", async () => {
  const ui = [[1, "s", "uid9"], [2, "s", "Zé"], [3, "v", 120], [4, "v", 7], [8, "m", [[1, "v", 4], [3, "s", "https://a/b.png"]]]];
  const payload = L.pbEncode([[1, "v", 1], [2, "m", [[1, "v", 11], [11, "m", [[2, "v", 0], [7, "m", ui]]]]]]);
  const req = await L.Account.openEnvelope(payload);
  assert.strictEqual(req[1][0], 11);
  const u = L.Account.parseLoginResponse(req);
  assert.deepStrictEqual({ userId: u.userId, name: u.name, xp: u.xp, level: u.level, avatar: u.avatar }, { userId: "uid9", name: "Zé", xp: 120, level: 7, avatar: "https://a/b.png" });
});

test("account messages from the server go to onApp, not to the 2016 core", () => {
  const t = new L.Translator("x/y");
  t.fromServer(hex("f100000000" + VER));
  let got = null;
  t.onApp = (p) => { got = toHex(p); };
  const r = t.fromServer(L.xorInPlace(hex("66" + "0801"), t.inKey));
  assert.strictEqual(r.toCore.length, 0);
  assert.strictEqual(got, "0801");
  // and the core's own 102 packets are dropped
  assert.strictEqual(t.fromCore(hex("660102")).toServer.length, 0);
});

test("onReady fires after the key and can queue the login", () => {
  const t = new L.Translator("web-arenas-live-v25-0.agario.miniclippt.com/eu-west-2/35-176-112-75");
  t.onReady = (res) => res.toServer.push(t.sendApp(new Uint8Array([8, 1])));
  const r = t.fromServer(hex("f1cac16c4d" + VER));
  assert.strictEqual(r.toServer.length, 1);
  assert.strictEqual(r.toServer[0].length, 3);
});

test("skin book: equippable, spine-less, free skins, manifest base", () => {
  const sb = new L.SkinBook();
  sb.load({
    "Gameplay - Equippable Skins": [
      { cellColor: "0x004F0F00", image: "Banana.png", productId: "skin_banana" },
      { cellColor: "0x0", image: "uses_spine", productId: "skin_alien" },
      { cellColor: "0x0", image: "grey_square.png", productId: "skin_empty" }],
    "Gameplay - Free Skins": [{ id: "Poland", image: "poland.png", showName: "YES" }, { id: "doge", image: "doge.png", showName: "NO" }]
  }, "https://c/live/v15/", { "Banana.png": 10900 }, "10935");
  assert.deepStrictEqual(sb.byName["%banana"], { url: "https://c/live/v15/10900/Banana.png", color: 0x004f0f }); // 0xRRGGBBAA -> RGB
  assert.deepStrictEqual(sb.byProduct.skin_alien, { url: null, color: 0, spine: true, spinePng: null });
  assert.strictEqual(sb.byName["%alien"], undefined);
  assert.strictEqual(sb.byName["%empty"], undefined);
  assert.deepStrictEqual(sb.free.poland, { url: "https://c/live/v15/10935/poland.png", showName: true });
  assert.strictEqual(sb.free.doge.showName, false);
});

test("onCell sees skins and names of every cell", () => {
  const t = new L.Translator("x/y");
  const seen = [];
  t.onCell = (s, n) => seen.push([s && Buffer.from(s).toString(), n && Buffer.from(n).toString()]);
  // cell 1 with skin "%banana" and name "bob"; cell 2 name only
  const pkt = hex("10" + "0000" + "01000000" + "00000000" + "00000000" + "2000" + "0c" + Buffer.from("%banana\0bob\0").toString("hex")
    + "02000000" + "00000000" + "00000000" + "2000" + "08" + Buffer.from("al\0").toString("hex") + "00000000" + "0000");
  t._cells(pkt);
  assert.deepStrictEqual(seen, [["%banana", "bob"], [null, "al"]]);
});

test("own cells get our nick once (today's server never sends it)", () => {
  const t = new L.Translator("x/y");
  t.ready = true;
  t.nick = "bob";
  t.ownIds = [7];
  // first appearance like the live capture: flags 0x82 (ext + color), ext 0x04 + player id
  const first = hex("10" + "0000" + "07000000" + "01000000" + "02000000" + "1e00" + "82" + "04" + "aabbcc" + "2a000000"
    + "09000000" + "01000000" + "02000000" + "1e00" + "00" + "00000000" + "0000");
  const out = t._cells(first);
  assert.strictEqual(toHex(out), "10" + "0000" + "07000000" + "01000000" + "02000000" + "1e00" + "8a" + "00" + "aabbcc" + Buffer.from("bob\0").toString("hex")
    + "09000000" + "01000000" + "02000000" + "1e00" + "00" + "00000000" + "0000");
  assertParses2016(out);
  assert.strictEqual(t.playerId, 42);
  // later updates are passed through untouched
  const later = hex("10" + "0000" + "07000000" + "05000000" + "06000000" + "2000" + "00" + "00000000" + "0000");
  assert.strictEqual(toHex(t._cells(later)), toHex(later));
});

test("teams pie: 7-byte entries become the 2016 f32 list", () => {
  const t = new L.Translator("x/y");
  // live capture: 3 teams, shares 0, 1, 0
  const live = Uint8Array.from([50, 3, 0, 0, 0, 0, 0, 0, 0, 50, 3, 0, 0, 0, 128, 63, 27, 0, 0, 0, 0, 0, 0, 0, 0, 108]);
  const out = t._teams(live);
  assert.strictEqual(toHex(out), "32" + "03000000" + "00000000" + "0000803f" + "00000000");
  // already in the 2016 layout: unchanged
  assert.strictEqual(toHex(t._teams(out)), toHex(out));
});

test("login response: wallet, equipped skin, boosts, free-coins timer, stats", async () => {
  const wi = (id, n) => [9, "m", [[1, "v", 1], [2, "s", id], [3, "v", n]]];
  const lr = [[7, "m", [[2, "s", "A"], [3, "v", 1], [4, "v", 2]]],
    [8, "m", [[1, "v", 42], [4, "v", 900], [5, "v", 300]]],
    wi("coin", 1234), wi("skin_banana", 1), wi("xp_boost_2x_1h", 3),
    [10, "m", [[1, "v", 1], [2, "v", 1], [3, "s", "skin_banana"]]],
    [10, "m", [[1, "v", 2], [2, "v", 5], [4, "v", 1]]],
    [11, "m", [[1, "s", "mass_boost_2x_1h"], [2, "v", 3000]]],
    [12, "m", [[1, "s", "hourlyBonus"], [2, "v", 600]]]];
  const req = await L.Account.openEnvelope(L.pbEncode([[1, "v", 1], [2, "m", [[1, "v", 11], [11, "m", lr]]]]));
  const u = L.Account.parseLoginResponse(req);
  assert.deepStrictEqual(u.wallet, { coin: 1234, skin_banana: 1, xp_boost_2x_1h: 3 });
  assert.strictEqual(u.skin, "skin_banana");
  assert.deepStrictEqual(u.boosts, [{ productId: "mass_boost_2x_1h", seconds: 3000 }]);
  assert.deepStrictEqual(u.timed, { hourlyBonus: 600 });
  assert.strictEqual(u.stats.gamesPlayed, 42);
  assert.strictEqual(u.stats.highestMass, 900);
});

test("account requests: equip skin, free coins, boost, wallet updates", () => {
  const req = (b) => L.pbDecode(L.pbDecode(b)[2][0]);
  const eq = req(L.Account.equipSkin("skin_banana"));
  assert.strictEqual(eq[1][0], 80);
  const set = L.pbDecode(L.pbDecode(eq[80][0])[1][0]);
  assert.deepStrictEqual([set[1][0], set[2][0], Buffer.from(set[3][0]).toString()], [1, 1, "skin_banana"]);
  const fc = req(L.Account.claimTimed("hourlyBonus"));
  assert.strictEqual(fc[1][0], 110);
  assert.strictEqual(Buffer.from(L.pbDecode(fc[110][0])[1][0]).toString(), "hourlyBonus");
  const bo = req(L.Account.activateBoost("xp_boost_2x_1h"));
  assert.strictEqual(bo[1][0], 112);
  const wu = L.pbEncode([[1, "s", "web"], [2, "m", [[1, "v", 0], [2, "m", [[2, "s", "coin"], [3, "v", 1300]]], [3, "v", 66]]]]);
  assert.deepStrictEqual(L.Account.walletUpdates(wu), [{ productId: "coin", amount: 1300 }]);
});

test("multibox world copy: apply cell updates, then rebuild them for a cleared core", () => {
  const w = new L.World();
  const name = (t) => Buffer.from(t + " ").toString("hex");
  // cell 7 (ours): colour + name; cell 9: colour + skin; then 9 moves (flags 0); 5 eats 3; 11 removed
  w.apply(hex("40" + "00".repeat(32)));
  w.apply(hex("10" + "0000" + "07000000" + "0a000000" + "f6ffffff" + "2000" + "0a" + "aabbcc" + name("bob")
    + "09000000" + "01000000" + "02000000" + "3000" + "06" + "112233" + name("%banana")
    + "03000000" + "00000000" + "00000000" + "0500" + "02" + "010203"
    + "0b000000" + "00000000" + "00000000" + "0500" + "02" + "040506" + "00000000" + "0000"));
  w.apply(hex("10" + "0100" + "09000000" + "03000000" + "09000000" + "64000000" + "c8000000" + "3100" + "00" + "00000000" + "0100" + "0b000000"));
  assert.deepStrictEqual(Object.keys(w.cells).sort(), ["7", "9"]);
  assert.strictEqual(w.cells[9].x, 100);
  assert.strictEqual(Buffer.from(w.cells[9].skin).toString(), "%banana");
  assert.deepStrictEqual(w.center([7]), { x: 10, y: -10 });
  const snap = w.snapshot([7]);
  assert.strictEqual(snap[0][0], 64);
  assert.strictEqual(snap[1][0], 16);
  assertParses2016(snap[1]);
  const again = new L.World(); again.apply(snap[1]);
  assert.strictEqual(Buffer.from(again.cells[7].name).toString(), "bob");
  assert.deepStrictEqual(Array.from(again.cells[9].rgb), [0x11, 0x22, 0x33]);
  assert.strictEqual(again.cells[9].size, 49);
  assert.strictEqual(L.pbDecode ? snap[2][0] : 0, 32); // our cell
  w.apply(hex("12"));
  assert.deepStrictEqual(Object.keys(w.cells), []);
});

test("leaderboard: our player id without the 0x08 flag still counts as us", () => {
  const t = new L.Translator("x/y");
  t.nick = "me"; t.ownIds = [42]; t.playerId = 777;
  const out = t._leaderboard(hex("35" + "06" + "416c6900" + "05000000" + "04" + "09030000"));
  assert.strictEqual(toHex(out), "31" + "02000000" + "00000000" + "416c6900" + "01000000" + "6d6500");
});

test("multibox merge: one owner per cell, new cells in full, cells the other connection sees stay", () => {
  const name = (t) => Buffer.from(t + " ").toString("hex");
  const mine = new L.World(), other = new L.World(), known = { 6: 1, 7: 1, 8: 1 }, owner = { 6: 1, 7: 0, 8: 1 };
  mine.apply(hex("10" + "0000" + "05000000" + "01000000" + "02000000" + "2000" + "0a" + "aabbcc" + name("ann") + "00000000" + "0000"));
  other.apply(hex("10" + "0000" + "06000000" + "00000000" + "00000000" + "1000" + "02" + "010203"
    + "08000000" + "00000000" + "00000000" + "1000" + "02" + "010203" + "00000000" + "0000"));
  // from connection 0: 5 moves (new to the core), 7 (ours to show), 8 (owned by 1: dropped); 6 and 7 leave its view
  const upd = hex("10" + "0000" + "05000000" + "03000000" + "04000000" + "2100" + "00"
    + "07000000" + "00000000" + "00000000" + "1000" + "00"
    + "08000000" + "09000000" + "09000000" + "1000" + "00" + "00000000" + "0200" + "06000000" + "07000000");
  mine.apply(upd);
  const out = L.mergeForCore(upd, 0, [mine, other], [[], []], known, owner);
  assertParses2016(out);
  assert.strictEqual(toHex(out), "10" + "0000"
    + "05000000" + "03000000" + "04000000" + "2100" + "0a" + "aabbcc" + name("ann")
    + "07000000" + "00000000" + "00000000" + "1000" + "00"
    + "00000000" + "0100" + "07000000");
  assert.deepStrictEqual(Object.keys(known).sort(), ["5", "6", "8"]);
  assert.strictEqual(owner[5], 0);
  // our own cells always come from their own connection
  const o2 = {}, k2 = { 9: 1 };
  const own = hex("10" + "0000" + "09000000" + "01000000" + "01000000" + "1000" + "00" + "00000000" + "0000");
  assert.strictEqual(toHex(L.mergeForCore(own, 0, [new L.World(), new L.World()], [[], [9]], k2, o2)), "10" + "0000" + "00000000" + "0000");
  assert.strictEqual(o2[9], 1);
});

// Mirrors jc() in the 2016 core (agario.core.pretty.js.js:4560).
function assertParses2016(u8) {
  const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  let p = 1;
  const eat = dv.getUint16(p, true); p += 2 + eat * 8;
  for (;;) {
    const id = dv.getUint32(p, true); p += 4;
    if (!id) break;
    p += 10;
    const fl = u8[p++];
    if (fl & 0x80) p++;
    if (fl & 0x02) p += 3;
    if (fl & 0x04) { while (u8[p] !== 0) p++; p++; }
    if (fl & 0x08) { while (u8[p] !== 0) p++; p++; }
    assert.ok(p <= u8.length, "cell overruns packet");
  }
  const rem = dv.getUint16(p, true); p += 2 + rem * 4;
  assert.strictEqual(p, u8.length, "cell packet length mismatch");
}

function assertLeaderboard49(u8) {
  const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  const n = dv.getUint32(1, true);
  let p = 5;
  for (let i = 0; i < n; i++) { p += 4; while (u8[p] !== 0) p++; p++; }
  assert.strictEqual(p, u8.length);
}

test("leaderboard: our entry carries a live own cell id (eaten/removed cells are dropped)", () => {
  const t = new L.Translator("x");
  t.ready = true; t.nick = "me"; t.ownIds = [10, 20];
  const u32 = (v) => [v & 255, v >>> 8 & 255, v >>> 16 & 255, v >>> 24 & 255];
  // cell update: cell 5 eats our cell 10; no cells; no removals
  t._cells(Uint8Array.from([16, 1, 0, ...u32(5), ...u32(10), ...u32(0), 0, 0]));
  assert.deepStrictEqual(t.ownIds, [20]);
  let lb = t._leaderboard(Uint8Array.from([53, 0x08]));
  assertLeaderboard49(lb);
  assert.strictEqual(new DataView(lb.buffer).getUint32(5, true), 1); // red: bit 0
  // removal list takes our last cell: falls back to 1
  t._cells(Uint8Array.from([16, 0, 0, ...u32(0), 1, 0, ...u32(20)]));
  assert.deepStrictEqual(t.ownIds, []);
  lb = t._leaderboard(Uint8Array.from([53, 0x08]));
  assert.strictEqual(new DataView(lb.buffer).getUint32(5, true), 1);
});

test("protobuf: negative int32 is a 10-byte varint", () => {
  assert.strictEqual(toHex(L.pbEncode([[4, "v", -5]])), "20fbffffffffffffffff01");
  assert.strictEqual(toHex(L.pbEncode([[4, "v", -1]])), "20ffffffffffffffffff01");
});

test("leaderboard 54 (party) has 2 more bytes before the 53 list", () => {
  const t = new L.Translator("x");
  t.ready = true; t.nick = "me"; t.ownIds = [77];
  const enc = (s) => [...Buffer.from(s, "utf8")];
  const u32 = (v) => [v & 255, v >>> 8 & 255, v >>> 16 & 255, v >>> 24 & 255];
  const lb = t._leaderboard(Uint8Array.from([54, 1, 0, 0x06, ...enc("land cruiser"), 0, ...u32(45031), 0x08, 0x06, ...enc("tired"), 0, ...u32(45099)]));
  assertLeaderboard49(lb);
  const dv = new DataView(lb.buffer);
  assert.strictEqual(dv.getUint32(1, true), 3);
  assert.strictEqual(Buffer.from(lb.subarray(9, 21)).toString(), "land cruiser"); // first entry, not an empty one
  assert.strictEqual(dv.getUint32(22, true), 1); // second entry is us: red
});

test("normalize: two connections with their own map offsets share one frame (border, cells, camera, mouse)", () => {
  const u32 = (v) => [v & 255, v >>> 8 & 255, v >>> 16 & 255, v >>> 24 & 255];
  const border = (b) => { const a = new Uint8Array(33); a[0] = 64; const dv = new DataView(a.buffer); b.forEach((v, i) => dv.setFloat64(1 + i * 8, v, true)); return a; };
  const cell = (x, y) => Uint8Array.from([16, 0, 0, ...u32(9), ...u32(x), ...u32(y), 100, 0, 0x02, 1, 2, 3, ...u32(0), 0, 0]);
  // borders measured in one party: same map, moved by (-4872, +1440) between the two connections
  const conns = [[[-8213, -7061, 5929, 7081], -1142, 10], [[-3341, -8501, 10801, 5641], 3730, -1430]].map(([b, cx, cy]) => {
    const t = new L.Translator("x"); t.normalize = true; t.ready = true;
    const r0 = { toCore: [], toServer: [] };
    t._handle(cell(cx + 100, cy + 200), r0, false);
    assert.strictEqual(r0.toCore.length, 0); // no border yet: dropped
    const res = { toCore: [], toServer: [] };
    t._handle(border(b), res, false);
    t._handle(cell(cx + 100, cy + 200), res, false);
    const cam = new Uint8Array(13); cam[0] = 17; new DataView(cam.buffer).setFloat32(1, cx + 5, true); new DataView(cam.buffer).setFloat32(5, cy - 5, true);
    t._handle(cam, res, false);
    const mouse = new Uint8Array(13); mouse[0] = 16; new DataView(mouse.buffer).setInt32(1, 100, true); new DataView(mouse.buffer).setInt32(5, 200, true);
    t.ready = false; t.fromCore(mouse); // queued, not encrypted
    return { t, res, cx, cy };
  });
  for (const { t, res, cx, cy } of conns) {
    const bd = new DataView(res.toCore[0].buffer);
    assert.deepStrictEqual([1, 9, 17, 25].map((o) => bd.getFloat64(o, true)), [-7071, -7071, 7071, 7071]);
    const w = new L.World(); w.apply(res.toCore[1]);
    assert.deepStrictEqual([w.cells[9].x, w.cells[9].y], [100, 200]);
    const cd = new DataView(res.toCore[2].buffer);
    assert.deepStrictEqual([cd.getFloat32(1, true), cd.getFloat32(5, true)], [5, -5]);
    const md = new DataView(t.queue[0].buffer);
    assert.deepStrictEqual([md.getInt32(1, true), md.getInt32(5, true)], [cx + 100, cy + 200]); // back in the server's frame
  }
});

test("multibox ids: a cell the other connection already shows (same place and size) takes its id", () => {
  const u32 = (v) => [v & 255, v >>> 8 & 255, v >>> 16 & 255, v >>> 24 & 255];
  const rec = (id, x, y, size, fl) => [...u32(id), ...u32(x), ...u32(y), size & 255, size >> 8, fl, ...(fl & 2 ? [1, 2, 3] : [])];
  const w0 = new L.World();
  w0.apply(Uint8Array.from([16, 0, 0, ...rec(500, -899, -256, 100, 0x03), ...rec(501, 10, 10, 12, 0x02), ...rec(502, 12, 30, 12, 0x02), ...u32(0), 0, 0]));
  const me = { alias: {}, claimed: {} };
  // other connection: same virus and the second pellet under its own ids, plus a cell w0 doesn't have
  const p = L.aliasIds(Uint8Array.from([16, 0, 0, ...rec(9001, -900, -256, 100, 0x03), ...rec(9002, 12, 30, 12, 0x02), ...rec(9003, 3000, 3000, 50, 0x02), ...u32(0), 0, 0]), me, w0);
  const w1 = new L.World(); w1.apply(p);
  assert.deepStrictEqual(Object.keys(w1.cells).map(Number).sort((a, b) => a - b), [500, 502, 9003]);
  // later updates (no colour) keep the alias; eaten cells and removals use it too and forget it
  const q = L.aliasIds(Uint8Array.from([16, 1, 0, ...u32(9001), ...u32(9002), ...rec(9001, -890, -250, 101, 0x01), ...u32(0), 1, 0, ...u32(9003)]), me, w0);
  const dv = new DataView(q.buffer);
  assert.deepStrictEqual([dv.getUint32(3, true), dv.getUint32(7, true), dv.getUint32(11, true)], [500, 502, 500]);
  assert.strictEqual(dv.getUint32(q.length - 4, true), 9003);
  assert.deepStrictEqual(me.alias, { 9001: 500 });
  // own cell (32) through the alias
  const own = L.aliasIds(Uint8Array.from([32, ...u32(9001)]), me, w0);
  assert.strictEqual(new DataView(own.buffer).getUint32(1, true), 500);
});

// ---- multibox: the same cells on two connections a tick apart (dedupeBoxes)
function cellPacket(cells) { // [[id, x, y, size], ...] -> 2016 cell update with colours
  const b = [16, 0, 0];
  const i32 = (v) => { const a = new Uint8Array(4); new DataView(a.buffer).setInt32(0, v, true); return [...a]; };
  for (const [id, x, y, size] of cells) b.push(...i32(id), ...i32(x), ...i32(y), size & 255, size >> 8, 0x02, 200, 50, 50);
  b.push(0, 0, 0, 0, 0, 0);
  return Uint8Array.from(b);
}
function box(own) { return { ids: { alias: {}, claimed: {} }, world: new L.World(), own: () => own || [] }; }
// a cell moving fast to the right: x at tick n
const fast = (n) => 1000 + 150 * n;

test("multibox: a split cell under two ids a tick apart becomes one (the core's id stays)", () => {
  const a = box(), b = box();
  for (let n = 0; n < 3; n++) a.world.apply(cellPacket([[100, fast(n), 500, 60]]));
  for (let n = 0; n < 2; n++) b.world.apply(cellPacket([[200, fast(n) + 2, 501, 60]])); // a tick behind, ~3 units off
  const drops = L.dedupeBoxes([a, b], { 100: 1, 200: 1 });
  assert.deepStrictEqual(drops, [200]);
  assert.strictEqual(b.ids.alias[200], 100); // b's next updates come as 100
  assert.ok(b.world.cells[100] && !b.world.cells[200]);
});

test("multibox: an own cell's id is never the one removed", () => {
  const a = box(), b = box([300]); // 300 is b's own cell (registered in the core with op 32)
  for (let n = 0; n < 3; n++) a.world.apply(cellPacket([[400, fast(n), 500, 60]]));
  for (let n = 0; n < 2; n++) b.world.apply(cellPacket([[300, fast(n), 500, 60]]));
  const drops = L.dedupeBoxes([a, b], { 300: 1, 400: 1 });
  assert.deepStrictEqual(drops, [400]);
  assert.strictEqual(a.ids.alias[400], 300);
  assert.ok(b.world.cells[300], "own cell untouched");
});

test("multibox: two split halves side by side pair with their own halves", () => {
  const a = box(), b = box();
  for (let n = 0; n < 3; n++) a.world.apply(cellPacket([[500, fast(n), 500, 60], [501, fast(n) + 125, 500, 60]]));
  for (let n = 0; n < 2; n++) b.world.apply(cellPacket([[600, fast(n) + 1, 499, 60], [601, fast(n) + 126, 501, 60]]));
  const drops = L.dedupeBoxes([a, b], { 500: 1, 501: 1, 600: 1, 601: 1 }).sort();
  assert.deepStrictEqual(drops, [600, 601]);
  assert.strictEqual(b.ids.alias[600], 500);
  assert.strictEqual(b.ids.alias[601], 501);
});

test("multibox: cells only one connection sees, or different cells, are left alone", () => {
  const a = box(), b = box();
  for (let n = 0; n < 3; n++) a.world.apply(cellPacket([[700, fast(n), 500, 60], [701, 3000, 3000, 40]]));
  for (let n = 0; n < 2; n++) b.world.apply(cellPacket([[800, fast(n), 900, 60], [801, 3000, 3000, 80]])); // 400 away / other size
  assert.deepStrictEqual(L.dedupeBoxes([a, b], { 700: 1, 701: 1, 800: 1, 801: 1 }), []);
});

test("multibox: an own cell the core doesn't show yet waits before the duplicate goes", () => {
  const a = box(), b = box([900]);
  for (let n = 0; n < 3; n++) a.world.apply(cellPacket([[950, fast(n), 500, 60]]));
  for (let n = 0; n < 2; n++) b.world.apply(cellPacket([[900, fast(n), 500, 60]]));
  assert.deepStrictEqual(L.dedupeBoxes([a, b], { 950: 1 }), []); // 900 not on screen yet: keep 950 for now
  assert.deepStrictEqual(L.dedupeBoxes([a, b], { 950: 1, 900: 1 }), [950]);
});

test("multibox: first sight matches a fast cell against where the other connection had it", () => {
  const a = box();
  for (let n = 0; n < 3; n++) a.world.apply(cellPacket([[100, fast(n), 500, 60]]));
  const me = { alias: {}, claimed: {} };
  const p = cellPacket([[555, fast(1) + 2, 501, 60]]); // this connection is a tick behind
  L.aliasIds(p, me, a.world);
  assert.strictEqual(new DataView(p.buffer).getUint32(3, true), 100);
  const q = cellPacket([[556, fast(3), 500, 60]]); // ...or a tick ahead
  L.aliasIds(q, { alias: {}, claimed: {} }, a.world);
  assert.strictEqual(new DataView(q.buffer).getUint32(3, true), 100);
});

test("multibox: small split pieces aren't matched with the other half on first sight", () => {
  const a = box();
  for (let n = 0; n < 3; n++) a.world.apply(cellPacket([[10, 2000 + n * 80, 500, 10], [11, 2020 + n * 80, 500, 10]]));
  const me = { alias: {}, claimed: {} };
  const p = cellPacket([[77, 2000 + 2 * 80 + 20 + 1, 500, 10]]); // the second piece, at the same tick
  L.aliasIds(p, me, a.world);
  assert.strictEqual(new DataView(p.buffer).getUint32(3, true), 11);
  const q = cellPacket([[78, 2000 + 2 * 80 + 10, 500, 10]]); // between the two: matches neither
  L.aliasIds(q, { alias: {}, claimed: {} }, a.world);
  assert.strictEqual(new DataView(q.buffer).getUint32(3, true), 78);
});

test("multibox: an id the core has as ours that's gone from both connections is a ghost after a second", () => {
  const a = box([1]), b = box([5]);
  a.world.apply(cellPacket([[1, 0, 0, 50]]));
  b.world.apply(cellPacket([[5, 100, 0, 50]]));
  const coreOwn = { 1: 1, 5: 1, 9: 1 }, since = {}; // 9: a split piece nobody has any more
  assert.deepStrictEqual(L.findGhosts(coreOwn, since, [a, b], 1000), []);
  assert.deepStrictEqual(L.findGhosts(coreOwn, since, [a, b], 1500), []);
  assert.deepStrictEqual(L.findGhosts(coreOwn, since, [a, b], 2000), [9]);
  assert.deepStrictEqual(Object.keys(coreOwn).sort(), ["1", "5"]);
  // ours on paper but no connection shows it (frozen): also a ghost
  const c = box([3]); const co = { 3: 1 }, s2 = {};
  L.findGhosts(co, s2, [c, null], 0);
  assert.deepStrictEqual(L.findGhosts(co, s2, [c, null], 1000), [3]);
  // a cell that comes back in time is not
  const d = box([4]); const co2 = { 4: 1 }, s3 = {};
  L.findGhosts(co2, s3, [d, null], 0);
  d.world.apply(cellPacket([[4, 0, 0, 50]]));
  assert.deepStrictEqual(L.findGhosts(co2, s3, [d, null], 1500), []);
});

test("cellsGone lists eaten and removed ids", () => {
  const u32 = (v) => [v & 255, v >>> 8 & 255, v >>> 16 & 255, v >>> 24 & 255];
  const p = Uint8Array.from([16, 1, 0, ...u32(7), ...u32(8), ...u32(0), 2, 0, ...u32(9), ...u32(10)]);
  assert.deepStrictEqual(L.cellsGone(p), [8, 9, 10]);
});

test("the version shown in game matches manifest.json", () => {
  const m = JSON.parse(require("fs").readFileSync(require("path").join(__dirname, "..", "manifest.json"), "utf8"));
  assert.strictEqual(L.CFG.version, m.version);
});

test("multibox leaderboard: the other connection's player is drawn as ours, with ids the core knows", () => {
  const t = new L.Translator("x");
  t.ready = true; t.nick = "me"; t.ownIds = [5]; t.playerId = 45000;
  t.lbOther = (pid) => pid === 45099;                      // the other connection's player
  const enc = (s) => [...Buffer.from(s, "utf8")];
  const u32 = (v) => [v & 255, v >>> 8 & 255, v >>> 16 & 255, v >>> 24 & 255];
  const lb = t._leaderboard(Uint8Array.from([53, 0x06, ...enc("cell two"), 0, ...u32(45099), 0x08, 0x06, ...enc("x"), 0, ...u32(1)]));
  const dv = new DataView(lb.buffer);
  assert.strictEqual(dv.getUint32(1, true), 3);
  assert.strictEqual(dv.getUint32(5, true), 1);            // 1. the other cell: ours (red)
  const second = 5 + 4 + Buffer.byteLength("cell two") + 1;
  assert.strictEqual(dv.getUint32(second, true), 1);       // 2. this cell: ours (red)
  assert.strictEqual(dv.getUint32(second + 4 + 3, true), 0); // 3. a stranger
});

test("multibox: a piece of ours frozen for 2 s while our other cells move is a ghost (never the biggest)", () => {
  const a = box([1, 2]);
  a.world.apply(cellPacket([[1, 0, 0, 120], [2, 300, 0, 30]]));
  for (let n = 0; n < 55; n++) a.world.apply(cellPacket([[1, n, 0, 120]])); // only the big one moves
  const co = { 1: 1, 2: 1 }, why = {};
  assert.deepStrictEqual(L.findGhosts(co, {}, [a, null], 0, why), [2]);
  assert.strictEqual(why[2], "frozen");
  // everything still (mouse on the cells): nothing is frozen
  const b = box([3, 4]);
  b.world.apply(cellPacket([[3, 0, 0, 120], [4, 300, 0, 30]]));
  for (let n = 0; n < 55; n++) b.world.apply(cellPacket([]));
  assert.deepStrictEqual(L.findGhosts({ 3: 1, 4: 1 }, {}, [b, null], 0), []);
});

test("multibox: a piece of ours that was eaten isn't brought back by a late update", () => {
  const wa = new L.World(), wb = new L.World(), known = {}, owner = {}, opts = { dead: {}, ownEver: { 5: 1 } };
  const u32 = (v) => [v & 255, v >>> 8 & 255, v >>> 16 & 255, v >>> 24 & 255];
  const upd = cellPacket([[5, 100, 100, 40]]);
  wb.apply(upd);
  L.mergeForCore(upd, 1, [wa, wb], [[], [5]], known, owner, opts); // on screen, ours (cell 2)
  assert.ok(known[5]);
  const eat = Uint8Array.from([16, 1, 0, ...u32(9), ...u32(5), ...u32(0), 0, 0]); // merged back on cell 2
  wb.apply(eat);
  L.mergeForCore(eat, 1, [wa, wb], [[], []], known, owner, opts);
  assert.ok(!known[5] && opts.dead[5]);
  // connection 1's view of it, one tick late: dropped (the core would make it ours again, frozen)
  const late = cellPacket([[5, 104, 100, 40]]);
  wa.apply(late);
  const out = L.mergeForCore(late, 0, [wa, wb], [[], []], known, owner, opts);
  assert.strictEqual(new DataView(out.buffer).getUint32(3, true), 0, "no cell in the packet");
  assert.ok(!known[5]);
});

test("cellUpdates: cells with positions, eaten and removed ids", () => {
  const L = require("../site/js/shim.js");
  const u32 = (v) => [v & 255, v >>> 8 & 255, v >>> 16 & 255, v >>> 24 & 255];
  const b = Uint8Array.from([16, 1, 0, ...u32(5), ...u32(6),
    ...u32(7), ...u32(-10 >>> 0), ...u32(20), 30, 0, 0x02, 1, 2, 3,
    ...u32(0), 1, 0, ...u32(8)]);
  assert.deepStrictEqual(L.cellUpdates(b), { cells: [{ id: 7, x: -10, y: 20, rgb: Uint8Array.from([1, 2, 3]) }], gone: [6, 8] });
});

test("stuckOwn: a piece that stopped while the rest of its connection moves", () => {
  const L = require("../site/js/shim.js");
  const now = 10000;
  const track = { 1: { changed: now - 50 }, 2: { changed: now - 1500 }, 3: { changed: now - 1500 }, 4: { changed: now - 3000 }, 5: { changed: now - 1500, muted: true } };
  // connection 0: 1 moves, 2 stuck; connection 1: 3 and 4 both still (stopped at the mouse)
  assert.deepStrictEqual(L.stuckOwn(track, [[1, 2], [3, 4]], now), [2]);
  assert.deepStrictEqual(L.stuckOwn(track, [[1, 2, 5]], now), [2]);
});

test("party: another player's cell (ext 0x04) isn't us; its name goes to the leaderboard", () => {
  const t = new L.Translator("x/y");
  t.ready = true; t.nick = "ring"; t.ownIds = [7];
  // cell 9 (someone else): flags 0x8a (ext + color + name "kurd"), ext 0x04 + player id 13
  const pkt = hex("10" + "0000" + "09000000" + "01000000" + "02000000" + "1e00" + "8a" + "04" + "aabbcc" + Buffer.from("kurd\0").toString("hex") + "0d000000"
    + "00000000" + "0000");
  t._cells(pkt);
  assert.strictEqual(t.playerId, 0);
  // the party leaderboard (54): kurd by id only, then us (0x08)
  const lb = t._leaderboard(hex("36" + "0200" + "04" + "0d000000" + "08"));
  const td = new TextDecoder();
  assert.strictEqual(td.decode(lb.subarray(9, 13)), "kurd");
  assert.strictEqual(lb[5], 0); // not ours
  assert.strictEqual(lb[14], 1); // ours
});

test("animated skins: stage 1 comes from their idle animation's spine .png", () => {
  const book = new L.SkinBook();
  book.load({
    "Gameplay - Equippable Skins": [
      { productId: "skin_alien_kid_level_1", image: "uses_spine", cellColor: "0x03620000" },
      { productId: "skin_banana", image: "Banana.png", cellColor: "0xffff00ff" },
    ],
    "Visual - Prod. Spine Animations": [
      { action: "glow", productId: "skin_alien_kid_level_1", spineFileName: "SkinEffects" },
      { action: "idle", productId: "skin_alien_kid_level_1", spineFileName: "Alien_Kid" },
    ],
  }, "https://cdn/live/v15/", { "Alien_Kid.png": "10935" }, "10935");
  const e = book.byProduct.skin_alien_kid_level_1;
  assert.strictEqual(e.spine, true);
  assert.strictEqual(e.spinePng, "https://cdn/live/v15/10935/Alien_Kid.png");
  assert.strictEqual(e.color, 0x036200);
  assert.strictEqual(book.byProduct.skin_banana.spinePng, null);
});

test("fitFrames: finds a mirrored connection's frame from the food both see", () => {
  let s = 7; const rnd = () => ((s = (s * 1664525 + 1013904223) >>> 0) / 4294967296);
  const world = []; for (let i = 0; i < 400; i++) world.push({ x: Math.round(rnd() * 5000 - 2500), y: Math.round(rnd() * 3000 - 1500), size: 10 + Math.floor(rnd() * 4) });
  // common frame = world; the other connection: X and Y flipped, shifted (and sees 300 of them, plus 50 others)
  const xf = { a: -1, b: 0, c: 0, d: -1, tx: -4425, ty: -1750 };
  const raw = world.slice(0, 300).map((p) => { const q = L.xfInv(xf, p.x, p.y); return { x: Math.round(q[0]), y: Math.round(q[1]), size: p.size }; });
  for (let i = 0; i < 50; i++) raw.push({ x: Math.round(rnd() * 9000), y: Math.round(rnd() * 9000), size: 11 });
  const got = L.fitFrames(world.slice(100), raw, 20);
  assert.ok(got, "found");
  assert.deepStrictEqual([got.a, got.b, got.c, got.d], [-1, 0, 0, -1]);
  assert.ok(Math.abs(got.tx - xf.tx) <= 2 && Math.abs(got.ty - xf.ty) <= 2, JSON.stringify(got));
  // a translator with that frame: cells, camera and mouse
  const t = new L.Translator("x/y"); t.normalize = true; t.calibrate = true; t.setXf(got);
  const p = L.xfPt(got, 100, 200), back = L.xfInv(got, p[0], p[1]);
  assert.deepStrictEqual(back.map(Math.round), [100, 200]);
  // nothing in common: no frame
  assert.strictEqual(L.fitFrames(world.slice(0, 100), raw.slice(200), 20), null);
});

test("fitFrames: with the per-axis scale of public servers (from the borders)", () => {
  let s = 11; const rnd = () => ((s = (s * 1664525 + 1013904223) >>> 0) / 4294967296);
  const world = []; for (let i = 0; i < 500; i++) world.push({ x: Math.round(rnd() * 12000 - 6000), y: Math.round(rnd() * 12000 - 6000), size: 10 + Math.floor(rnd() * 4) });
  const xf = { a: 1, b: 0, c: 0, d: -1, sx: 0.996, sy: 1.0015, tx: 674, ty: 709 };
  const raw = world.map((p) => { const q = L.xfInv(xf, p.x, p.y); return { x: Math.round(q[0]), y: Math.round(q[1]), size: p.size }; });
  const got = L.fitFrames(world, raw, 20, (a) => (a ? [0.996, 1.0015] : [1.0015, 0.996]));
  assert.ok(got);
  assert.deepStrictEqual([got.a, got.d, got.sx, got.sy], [1, -1, 0.996, 1.0015]);
  // every food lands within a unit or two of where the common frame has it
  let worst = 0; raw.forEach((q, i) => { const p = L.xfPt(got, q.x, q.y); worst = Math.max(worst, Math.hypot(p[0] - world[i].x, p[1] - world[i].y)); });
  assert.ok(worst < 3, "worst " + worst);
});

test("shared colours: a player gets the same colour on every connection, its ejected mass too", () => {
  const table = {};
  const colorFor = (pid, rgb) => table[pid] || (table[pid] = rgb);
  const mk = (rgb) => { const t = new L.Translator("x/y"); t.ready = true; t.colorFor = colorFor; return t; };
  const player = (id, rgb) => "10" + "0000" + id + "01000000" + "02000000" + "2000" + "8a" + "04" + rgb + Buffer.from("bob\0").toString("hex") + "2a000000";
  const mass = (id, rgb) => id + "05000000" + "06000000" + "0d00" + "22" + rgb;
  const a = mk(), b = mk();
  const outA = a._cells(hex(player("09000000", "ff0000") + "00000000" + "0000"));
  // connection b sees the same player (id 42) in green, and its ejected mass in green too
  const outB = b._cells(hex(player("07000000", "00ff00") + "00000000" + "0000"));
  const outM = b._cells(hex("10" + "0000" + mass("0b000000", "00ff00") + "00000000" + "0000"));
  const rgbAt = (u8) => toHex(u8.subarray(19, 22)); // op, eat count, id, x, y, size, flags, ext, then rgb
  assert.strictEqual(rgbAt(outA), "ff0000");
  assert.strictEqual(rgbAt(outB), "ff0000");
  assert.strictEqual(toHex(outM.subarray(18, 21)), "ff0000"); // no ext byte: rgb right after the flags
});
