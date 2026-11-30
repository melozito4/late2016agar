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
  assert.strictEqual(toHex(a), "31" + "03000000" + "00000000" + "416c6900" + "00000000" + "00" + "2a000000" + "6d6500");
  const b = t._leaderboard(hex("35" + "04" + "05000000"));
  assert.strictEqual(toHex(b), "31" + "01000000" + "00000000" + "416c6900");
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
