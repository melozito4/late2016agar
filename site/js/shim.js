/*
 * Late2016agar shim: lets the late-2016 agar.io client (asm.js core, protocol 9)
 * play on today's official servers (protocol 23).
 *
 *   core 2016  <->  LateSocket (this file)  <->  real WebSocket  <->  agar.io server
 *
 * The protocol notes this is based on are in PROTOCOL.md at the project root.
 * The pure parts (Translator, LZ4, murmur2) also run under Node for tests.
 */
(function (root) {
  "use strict";

  var CFG = {
    master: "https://webbouncer-live-v8-0.agario.miniclippt.com",
    protocolVersion: 23,
    clientVersion: 31129,
    supportProtoHeader: "15.0.3",
    debug: false
  };

  // ---------------------------------------------------------------- crypto
  var M = 0x5bd1e995;

  function murmur2(str, seed) {
    var l = str.length, h = (seed ^ l) >>> 0, i = 0, k;
    while (l >= 4) {
      k = (str.charCodeAt(i) & 255) | ((str.charCodeAt(i + 1) & 255) << 8) |
          ((str.charCodeAt(i + 2) & 255) << 16) | ((str.charCodeAt(i + 3) & 255) << 24);
      k = Math.imul(k, M); k ^= k >>> 24; k = Math.imul(k, M);
      h = Math.imul(h, M) ^ k;
      l -= 4; i += 4;
    }
    switch (l) {
      case 3: h ^= (str.charCodeAt(i + 2) & 255) << 16; // falls through
      case 2: h ^= (str.charCodeAt(i + 1) & 255) << 8;  // falls through
      case 1: h ^= str.charCodeAt(i) & 255; h = Math.imul(h, M);
    }
    h ^= h >>> 13; h = Math.imul(h, M); h ^= h >>> 15;
    return h >>> 0;
  }

  function rotateKey(e) {
    e = Math.imul(e, M);
    e = Math.imul(e >>> 24 ^ e, M) ^ 114296087;
    e = Math.imul(e >>> 13 ^ e, M);
    return (e >>> 15 ^ e) >>> 0;
  }

  function xorInPlace(u8, key) {
    var k0 = key & 255, k1 = (key >>> 8) & 255, k2 = (key >>> 16) & 255, k3 = (key >>> 24) & 255;
    for (var i = 0; i < u8.length; i++) {
      switch (i & 3) {
        case 0: u8[i] ^= k0; break;
        case 1: u8[i] ^= k1; break;
        case 2: u8[i] ^= k2; break;
        default: u8[i] ^= k3;
      }
    }
    return u8;
  }

  // ------------------------------------------------------------------- LZ4
  function lz4Block(src, outLen) {
    var out = new Uint8Array(outLen), i = 0, j = 0, n = src.length;
    while (i < n) {
      var token = src[i++], lit = token >>> 4, b;
      if (lit === 15) { do { b = src[i++]; lit += b; } while (b === 255 && i < n); }
      for (var x = 0; x < lit; x++) out[j++] = src[i++];
      if (i >= n) break;
      var off = src[i] | (src[i + 1] << 8); i += 2;
      if (!off) throw new Error("lz4: zero offset");
      var ml = token & 15;
      if (ml === 15) { do { b = src[i++]; ml += b; } while (b === 255 && i < n); }
      ml += 4;
      for (x = 0; x < ml; x++, j++) out[j] = out[j - off];
    }
    return j === outLen ? out : out.subarray(0, j);
  }

  // ----------------------------------------------------------- byte utils
  function Reader(u8, pos) { this.u = u8; this.p = pos || 0; this.v = new DataView(u8.buffer, u8.byteOffset, u8.byteLength); }
  Reader.prototype.u8 = function () { return this.u[this.p++]; };
  Reader.prototype.u16 = function () { var r = this.v.getUint16(this.p, true); this.p += 2; return r; };
  Reader.prototype.u32 = function () { var r = this.v.getUint32(this.p, true); this.p += 4; return r; };
  Reader.prototype.left = function () { return this.u.length - this.p; };
  Reader.prototype.strBytes = function () { // NUL-terminated, returns bytes without NUL
    var s = this.p;
    while (this.p < this.u.length && this.u[this.p] !== 0) this.p++;
    var r = this.u.subarray(s, this.p);
    if (this.p < this.u.length) this.p++;
    return r;
  };

  function Writer() { this.a = []; }
  Writer.prototype.u8 = function (v) { this.a.push(v & 255); return this; };
  Writer.prototype.u32 = function (v) { this.a.push(v & 255, (v >>> 8) & 255, (v >>> 16) & 255, (v >>> 24) & 255); return this; };
  Writer.prototype.bytes = function (b) { for (var i = 0; i < b.length; i++) this.a.push(b[i]); return this; };
  Writer.prototype.out = function () { return new Uint8Array(this.a); };

  var utf8enc = typeof TextEncoder !== "undefined" ? new TextEncoder() : null;
  var utf8dec = typeof TextDecoder !== "undefined" ? new TextDecoder("utf-8") : null;

  // ------------------------------------------------------------ translator
  /**
   * Stateful protocol translator for one connection.
   * fromServer(u8) -> { toCore: [Uint8Array], toServer: [Uint8Array] }
   * fromCore(u8)   -> { toServer: [Uint8Array] }
   * `endpoint` is endpoints.https from findServer (host + path, no scheme).
   */
  function Translator(endpoint) {
    this.endpoint = endpoint;
    this.inKey = 0;          // decrypt key for server -> client
    this.outKey = 0;         // encrypt key for client -> server
    this.serverKey = 0;      // K from opcode 241, echoed in mouse packets
    this.ready = false;      // 241 received
    this.queue = [];         // core packets waiting for 241
    this.ownIds = [];
    this.namedOwn = {};      // own cell ids that already got our nick
    this.playerId = 0;       // our player id (ext & 0x04 bytes on our cells)
    this.nick = "";
    this.lbNames = {};       // leaderboard id -> name cache
    this.border = null;      // [minX, minY, maxX, maxY]
    this.stats = { in: {}, out: {}, dropIn: {}, dropOut: {} };
  }

  Translator.handshake = function () {
    var a = new Uint8Array(5); a[0] = 254; new DataView(a.buffer).setUint32(1, CFG.protocolVersion, true);
    var b = new Uint8Array(9); b[0] = 255; new DataView(b.buffer).setUint32(1, CFG.clientVersion, true);
    return [a, b];
  };

  Translator.prototype._encrypt = function (u8) {
    var c = new Uint8Array(u8);
    // mouse packets carry the server key; set it here so queued ones get it too
    if (c[0] === 16 && c.length === 13) new DataView(c.buffer).setUint32(9, this.serverKey, true);
    xorInPlace(c, this.outKey);
    this.outKey = rotateKey(this.outKey);
    return c;
  };

  Translator.prototype._count = function (bucket, op) { bucket[op] = (bucket[op] || 0) + 1; };

  // ---- client (core 2016) -> server
  Translator.prototype.fromCore = function (u8) {
    var res = { toServer: [] };
    if (!u8.length) return res;
    var op = u8[0];
    switch (op) {
      case 254: case 255: // our own handshake already went out
      case 227:           // pong: we answer pings ourselves
        this._count(this.stats.dropOut, op);
        return res;
      case 0: { // spawn: 00 nick\0 (UTF-8)
        var body = u8.subarray(1);
        var end = body.indexOf(0); if (end < 0) end = body.length;
        var nb = body.subarray(0, end);
        try { this.nick = utf8dec ? utf8dec.decode(nb) : String.fromCharCode.apply(null, nb); } catch (e) { this.nick = ""; }
        var p = new Uint8Array(nb.length + 2); p.set(nb, 1); // p[0] = 0, last = 0
        u8 = p;
        break;
      }
      case 16: { // mouse: 10 i32 x i32 y u32 key
        if (u8.length < 13) return res;
        u8 = new Uint8Array(u8.subarray(0, 13)); // key filled in by _encrypt
        break;
      }
      case 1: case 17: case 18: case 19: case 21:
        u8 = new Uint8Array(u8);
        break;
      default:
        this._count(this.stats.dropOut, op);
        return res;
    }
    this._count(this.stats.out, op);
    if (!this.ready) { this.queue.push(u8); return res; }
    res.toServer.push(this._encrypt(u8));
    return res;
  };

  // ---- server -> client (core 2016)
  Translator.prototype.fromServer = function (raw) {
    var res = { toCore: [], toServer: [] };
    var u8 = new Uint8Array(raw);
    if (!this.ready) {
      if (u8[0] === 241 && u8.length >= 5) this._onKey(u8, res);
      else this._count(this.stats.dropIn, "pre-key:" + u8[0]);
      return res;
    }
    xorInPlace(u8, this.inKey);
    this._handle(u8, res, true);
    return res;
  };

  Translator.prototype._onKey = function (u8, res) {
    var r = new Reader(u8, 1);
    this.serverKey = r.u32();
    var vb = r.strBytes(), ver = "";
    for (var i = 0; i < vb.length; i++) ver += String.fromCharCode(vb[i]);
    this.serverVersion = ver;
    this.inKey = (this.serverKey ^ CFG.clientVersion) >>> 0;
    this.outKey = murmur2(this.endpoint + ver, 255);
    this.ready = true;
    for (var q = 0; q < this.queue.length; q++) res.toServer.push(this._encrypt(this.queue[q]));
    this.queue = [];
    if (this.onReady) this.onReady(res);
  };

  // Account/app message (opcode 102, protobuf Envelope). Only valid once ready.
  Translator.prototype.sendApp = function (payload) {
    var p = new Uint8Array(payload.length + 1);
    p[0] = 102; p.set(payload, 1);
    this._count(this.stats.out, 102);
    return this._encrypt(p);
  };

  Translator.prototype._handle = function (u8, res, topLevel) {
    var op = u8[0];
    this._count(this.stats.in, op);
    switch (op) {
      case 255: { // LZ4 container
        var size = new DataView(u8.buffer, u8.byteOffset, u8.byteLength).getUint32(1, true);
        var inner;
        try { inner = lz4Block(u8.subarray(5), size); } catch (e) { this._count(this.stats.dropIn, "lz4err"); return; }
        if (inner.length) this._handle(inner, res, false);
        return;
      }
      case 16: res.toCore.push(this._cells(u8)); return;
      case 18:
        if (topLevel) this.inKey = rotateKey(this.inKey);
        this.ownIds = []; this.namedOwn = {};
        res.toCore.push(new Uint8Array([18]));
        return;
      case 20: this.ownIds = []; this.namedOwn = {}; res.toCore.push(new Uint8Array([20])); return;
      case 32:
        if (u8.length >= 5) this.ownIds.push(new DataView(u8.buffer, u8.byteOffset).getUint32(1, true));
        res.toCore.push(new Uint8Array(u8));
        return;
      case 17:
        res.toCore.push(new Uint8Array(u8));
        return;
      case 50: res.toCore.push(this._teams(u8)); return;
      case 64: { // border (or, while playing, a view rect we don't need)
        if (u8.length < 33) return;
        var dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
        var b = [dv.getFloat64(1, true), dv.getFloat64(9, true), dv.getFloat64(17, true), dv.getFloat64(25, true)];
        var w = b[2] - b[0], h = b[3] - b[1];
        var isBorder = !this.border ? (w > 5000 && h > 5000 && Math.abs(w - h) < w * 0.05)
          : (Math.abs(w - (this.border[2] - this.border[0])) < 1 && Math.abs(h - (this.border[3] - this.border[1])) < 1);
        if (!isBorder) { this._count(this.stats.dropIn, "64view"); return; }
        this.border = b;
        res.toCore.push(new Uint8Array(u8.subarray(0, 33)));
        return;
      }
      case 53: case 54: res.toCore.push(this._leaderboard(u8)); return;
      case 226: { // ping -> pong with same payload
        var pong = new Uint8Array(u8.length); pong.set(u8); pong[0] = 227;
        res.toServer.push(this._encrypt(pong));
        return;
      }
      case 85: case 87:
        this._count(this.stats.dropIn, op);
        if (this.onCaptcha) this.onCaptcha(op);
        return;
      case 102: // account protobuf: handled by the shim, the 2016 UI can't parse today's schema
        if (this.onApp) this.onApp(u8.subarray(1));
        return;
      default:
        this._count(this.stats.dropIn, op);
    }
  };

  // Cell update. Two differences with the 2016 core:
  // - it already skips the `ext` byte (flag 0x80) but not the 4 bytes (our
  //   player id) that follow the name when ext & 0x04: they're removed;
  // - today's server never sends our own name (the official client draws it
  //   locally): it's added to our cells, from the nick we spawned with.
  Translator.prototype._cells = function (u8) {
    var r = new Reader(u8, 1);
    var eat = r.u16();
    var needsRewrite = false, cellsStart = r.p + eat * 8, hook = this.onCell;
    var own = this.ownIds, named = this.namedOwn;
    var nick = this.nick && utf8enc ? utf8enc.encode(this.nick) : null;
    // scan first: most packets need no rewrite
    r.p = cellsStart;
    while (r.left() >= 4) {
      var id = r.u32(); if (!id) break;
      r.p += 10;
      var fl = r.u8(), ext = 0, skin = null, name = null;
      if (fl & 0x80) ext = r.u8();
      if (fl & 0x02) r.p += 3;
      if (fl & 0x04) skin = r.strBytes();
      if (fl & 0x08) name = r.strBytes();
      if (ext & 0x04) { needsRewrite = true; this.playerId = new DataView(u8.buffer, u8.byteOffset).getUint32(r.p, true); r.p += 4; }
      if (nick && !name && !named[id] && own.indexOf(id) >= 0) needsRewrite = true;
      if (hook && (skin || name)) hook(skin, name);
    }
    if (!needsRewrite) return new Uint8Array(u8);

    var w = new Writer();
    w.bytes(u8.subarray(0, cellsStart));
    r.p = cellsStart;
    while (r.left() >= 4) {
      var start = r.p;
      var cid = r.u32();
      if (!cid) { w.u32(0); break; }
      r.p += 10;
      var flags = r.u8(), ex = 0;
      if (flags & 0x80) ex = r.u8();
      var mid = r.p;                       // rgb + skin start here
      if (flags & 0x02) r.p += 3;
      if (flags & 0x04) r.strBytes();
      var nameStart = r.p;
      if (flags & 0x08) r.strBytes();
      var end = r.p;
      if (ex & 0x04) r.p += 4;
      var isOwn = own.indexOf(cid) >= 0;
      var inject = nick && !(flags & 0x08) && !named[cid] && isOwn;
      if (isOwn && ((flags & 0x08) || inject)) named[cid] = 1;
      w.bytes(u8.subarray(start, start + 14));            // id, x, y, size
      w.u8(inject ? flags | 0x08 : flags);
      if (flags & 0x80) w.u8(ex & ~0x04);
      w.bytes(u8.subarray(mid, nameStart));                // rgb, skin
      if (inject) { w.bytes(nick); w.u8(0); } else w.bytes(u8.subarray(nameStart, end));
    }
    w.bytes(u8.subarray(r.p)); // u16 removal count + ids
    return w.out();
  };

  // Teams pie. Today: u32 count, then per team f32 share + 3 more bytes.
  // 2016 core: u32 count, then f32 share per team.
  Translator.prototype._teams = function (u8) {
    if (u8.length < 5) return new Uint8Array(u8);
    var dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
    var n = dv.getUint32(1, true);
    if (n > 64) return new Uint8Array(u8);
    var stride = u8.length === 5 + n * 7 ? 7 : u8.length === 5 + n * 4 ? 4 : 0;
    if (!stride || stride === 4) return new Uint8Array(u8);
    var out = new Uint8Array(5 + n * 4), ov = new DataView(out.buffer);
    out[0] = 50; ov.setUint32(1, n, true);
    for (var i = 0; i < n; i++) ov.setFloat32(5 + i * 4, dv.getFloat32(5 + i * 7, true), true);
    return out;
  };

  // 53 -> 49: u32 count, then (u32 id, name\0) per entry.
  Translator.prototype._leaderboard = function (u8) {
    var r = new Reader(u8, 1), entries = [];
    while (r.left() > 0) {
      var fl = r.u8(), name = null, id = 0;
      if (fl & 0x02) name = r.strBytes();
      if (fl & 0x04) { if (r.left() < 4) break; id = r.u32(); }
      if (fl & 0x08) { name = utf8enc ? utf8enc.encode(this.nick) : []; id = this.ownIds[0] || 1; }
      else if (fl & 0x04) {
        if (name) this.lbNames[id] = name; else name = this.lbNames[id];
      }
      entries.push({ id: id, name: name || new Uint8Array(0), me: !!(fl & 0x08) });
    }
    // today's servers send up to 30 entries; the 2016 board showed 10
    entries = entries.slice(0, 10);
    var w = new Writer().u8(49).u32(entries.length);
    for (var i = 0; i < entries.length; i++) {
      w.u32(entries[i].me ? entries[i].id : 0).bytes(entries[i].name).u8(0);
    }
    return w.out();
  };

  // -------------------------------------------------------------- protobuf
  // Minimal protobuf codec for the account messages (opcode 102).
  // encode: fields = [[num, "v"|"s"|"b"|"m", value], ...]  ("m" value = nested fields)
  function pbVarint(out, v) {
    v = Number(v);
    while (v > 127) { out.push((v % 128) | 128); v = Math.floor(v / 128); }
    out.push(v);
  }
  function pbEncode(fields) {
    var out = [];
    for (var i = 0; i < fields.length; i++) {
      var num = fields[i][0], t = fields[i][1], v = fields[i][2];
      if (v === null || v === undefined) continue;
      if (t === "v") { pbVarint(out, num * 8); pbVarint(out, v); continue; }
      var b = t === "s" ? (utf8enc ? utf8enc.encode(String(v)) : []) : t === "m" ? pbEncode(v) : v;
      pbVarint(out, num * 8 + 2); pbVarint(out, b.length);
      for (var j = 0; j < b.length; j++) out.push(b[j]);
    }
    return new Uint8Array(out);
  }
  // decode: { num: [value, ...] }, varints as Number, length-delimited as Uint8Array
  function pbDecode(u8) {
    var res = {}, p = 0, n = u8.length;
    function varint() {
      var v = 0, mul = 1, b;
      do { if (p >= n) throw new Error("pb: truncated varint"); b = u8[p++]; v += (b & 127) * mul; mul *= 128; } while (b & 128);
      return v;
    }
    while (p < n) {
      var tag = varint(), num = Math.floor(tag / 8), wt = tag & 7, val;
      if (wt === 0) val = varint();
      else if (wt === 2) { var len = varint(); if (p + len > n) throw new Error("pb: truncated field"); val = u8.subarray(p, p + len); p += len; }
      else if (wt === 1) { val = u8.subarray(p, p + 8); p += 8; }
      else if (wt === 5) { val = u8.subarray(p, p + 4); p += 4; }
      else throw new Error("pb: wire type " + wt);
      (res[num] = res[num] || []).push(val);
    }
    return res;
  }
  function pbStr(b) { return b ? (utf8dec ? utf8dec.decode(b) : "") : ""; }

  // Account protocol (today's schema, see PROTOCOL.md).
  var Account = {
    VERSION: "3.11.29",
    REALM: { facebook: 2, google: 4 },
    // Envelope{1 contentType=1, 2 Req{1 type, <type> payload}}
    envelope: function (type, payloadFields) {
      return pbEncode([[1, "v", 1], [2, "m", [[1, "v", type], [type, "m", payloadFields]]]]);
    },
    loginRequest: function (provider, token) {
      return Account.envelope(10, [
        [1, "v", Account.REALM[provider]],
        [2, "m", [[1, "v", 5], [2, "s", Account.VERSION], [3, "v", 0], [4, "v", 0]]],
        [3, "m", [[1, "s", token]]]
      ]);
    },
    pong: function (pingId) { return Account.envelope(31, [[1, "v", pingId]]); },
    // -> { type, req } where req is the decoded Req; compressed envelopes need inflate (async in browsers)
    openEnvelope: function (u8, inflate) {
      var env = pbDecode(u8);
      if (env[2]) return Promise.resolve(pbDecode(env[2][0]));
      if (env[3] && inflate) return inflate(env[3][0]).then(pbDecode);
      return Promise.resolve(null);
    },
    parseLoginResponse: function (req) {
      var lr = req[11] && pbDecode(req[11][0]);
      if (!lr || !lr[7]) return null;
      var ui = pbDecode(lr[7][0]);
      var realm = ui[8] ? pbDecode(ui[8][0]) : {};
      return {
        userId: pbStr(ui[1] && ui[1][0]),
        name: pbStr(ui[2] && ui[2][0]),
        xp: ui[3] ? ui[3][0] : 0,
        level: ui[4] ? ui[4][0] : 1,
        avatar: pbStr(realm[3] && realm[3][0])
      };
    }
  };

  // ------------------------------------------------------- findServer body
  // Bouncer request: 1 regionInfo{1 region, 2 gamemode}, 3 getToken{1 token}
  function bouncerBody(region, mode, partyToken) {
    var f = [[1, "m", [[1, "s", region], [2, "s", mode]]]];
    if (partyToken) f.push([3, "m", [[1, "s", partyToken]]]);
    return pbEncode(f);
  }
  function findServerBody(region, mode) { return bouncerBody(region, mode); }

  // 2016 MC sends region+mode glued together, e.g. "EU-London" or "EU-London:teams"
  function splitRegionMode(q) {
    q = String(q || "");
    var i = q.indexOf(":");
    var region = i < 0 ? q : q.slice(0, i), mode = i < 0 ? "" : q.slice(i);
    if (!mode || mode === ":") mode = ":ffa";
    return { region: region || "EU-London", mode: mode };
  }

  // Skin registry: maps the skin strings servers send to image URLs from today's config.
  function SkinBook() { this.byName = {}; this.free = {}; }
  // config: parsed GameConfiguration.json (gameConfig), base: ".../live/v15/" , manifest: {image -> base id}
  SkinBook.prototype.load = function (config, base, manifest, cid) {
    var url = function (img) { return base + (manifest[img] || cid) + "/" + img; };
    var eq = config["Gameplay - Equippable Skins"] || [];
    for (var i = 0; i < eq.length; i++) {
      var s = eq[i];
      if (!s.productId || !s.image || s.image === "uses_spine" || s.productId === "skin_empty") continue;
      var reg = s.productId.indexOf("skin_") === 0 ? "%" + s.productId.slice(5) : s.productId;
      this.byName[reg] = { url: url(s.image), color: parseInt(s.cellColor, 16) || 0 };
    }
    var fr = config["Gameplay - Free Skins"] || [];
    for (var k = 0; k < fr.length; k++) {
      if (!fr[k].id || !fr[k].image) continue;
      this.free[String(fr[k].id).toLowerCase()] = { url: url(fr[k].image), showName: fr[k].showName !== "NO" };
    }
  };

  var api = {
    CFG: CFG, murmur2: murmur2, rotateKey: rotateKey, xorInPlace: xorInPlace, lz4Block: lz4Block,
    Translator: Translator, findServerBody: findServerBody, bouncerBody: bouncerBody, splitRegionMode: splitRegionMode,
    pbEncode: pbEncode, pbDecode: pbDecode, Account: Account, SkinBook: SkinBook
  };
  root.Late2016 = api;
  if (typeof module !== "undefined" && module.exports) module.exports = api;

  // ============================================================ browser only
  if (typeof window === "undefined" || typeof document === "undefined") return;

  var DEBUG = CFG.debug || /[?&]late_debug=1/.test(location.search);
  var log = function () { if (DEBUG) console.log.apply(console, ["[late2016]"].concat([].slice.call(arguments))); };
  var state = api.state = { endpoint: null, socket: null, partyToken: null, region: "EU-London", mode: ":ffa" };

  function masterPost(path, body) {
    return fetch(CFG.master + "/" + path, {
      method: "POST",
      headers: {
        "Content-Type": "application/octet-stream",
        "x-client-version": String(CFG.clientVersion),
        "x-support-proto-version": CFG.supportProtoHeader
      },
      body: body
    }).then(function (r) {
      return r.text().then(function (t) {
        if (!r.ok) throw new Error(path + " HTTP " + r.status + " " + t.slice(0, 80));
        return JSON.parse(t);
      });
    });
  }

  function endpointOf(j) {
    if (!j || !j.endpoints || !j.endpoints.https || j.endpoints.https === "0.0.0.0:0") throw new Error("no endpoint: " + JSON.stringify(j).slice(0, 200));
    return j.endpoints.https;
  }

  function countryFromLocale() {
    var l = (navigator.languages && navigator.languages[0]) || navigator.language || "";
    var m = /-([A-Za-z]{2})$/.exec(l);
    return m ? m[1].toUpperCase() : "US";
  }

  // ---------------------------------------------------------------- skins
  var skins = api.skins = { book: new SkinBook(), ready: false, registered: {}, queued: {}, pending: [] };
  var CONFIG_BASE = "https://configs-web.agario.miniclippt.com/live/v15/";
  var CUSTOM_SKINS = "https://configs.agario.miniclippt.com/live/custom_skins/";

  function loadSkinConfig() {
    fetch(CFG.master + "/getLatestID").then(function (r) { return r.text(); }).then(function (cid) {
      cid = String(cid).trim();
      if (!/^\d+$/.test(cid)) throw new Error("getLatestID: " + cid.slice(0, 40));
      return Promise.all([
        fetch(CONFIG_BASE + cid + "/GameConfiguration.json").then(function (r) { return r.json(); }),
        fetch(CONFIG_BASE + cid + "/checksums/_manifestBase.json").then(function (r) { return r.json(); }).catch(function () { return { assets: [] }; }),
        cid
      ]);
    }).then(function (v) {
      var manifest = {};
      (v[1].assets || []).forEach(function (a) { manifest[a.id] = a.base; });
      var gc = v[0].gameConfig || {};
      skins.book.load(gc, CONFIG_BASE, manifest, v[2]);
      acct.xpTable = gc["Gameplay - XP to Level"] || null;
      if (acct.user) showProfile(acct.user);
      skins.ready = true;
      log("skin config", v[2], Object.keys(skins.book.byName).length, "skins,", Object.keys(skins.book.free).length, "free");
      var p = skins.pending; skins.pending = [];
      p.forEach(function (n) { ensureSkin(n[0], n[1]); });
    }).catch(function (e) { console.warn("[late2016] skin config failed:", e); });
  }

  function coreRegister(name, regName, url, flags, color) {
    if (!window.core || !window.core.registerSkin) return false;
    try { window.core.registerSkin(name, regName, url, flags, color); return true; } catch (e) { console.warn("[late2016] registerSkin", e); return false; }
  }

  // kind "skin": a skin string from a cell (e.g. "%banana"); kind "name": a cell name (free skins like "poland")
  function ensureSkin(kind, s) {
    var key = kind + ":" + s;
    if (skins.registered[key]) return;
    if (!skins.ready) {
      if (!skins.queued[key] && skins.pending.length < 500) { skins.queued[key] = 1; skins.pending.push([kind, s]); }
      return;
    }
    if (kind === "skin") {
      var e = skins.book.byName[s];
      if (e) { if (coreRegister(null, s, e.url, 2, e.color)) skins.registered[key] = 2; return; }
      if (s.charAt(0) === "%") { // custom skin
        skins.registered[key] = 1;
        var id = "skin_" + s.slice(1);
        fetch(CUSTOM_SKINS + id + ".meta").then(function (r) { return r.ok ? r.text() : ""; }).then(function (meta) {
          var m = /<key>color<\/key>\s*<(?:integer|string)>([^<]+)</.exec(meta);
          var color = m ? (parseInt(m[1], m[1].indexOf("0x") === 0 ? 16 : 10) || 0) : 0;
          if (coreRegister(null, s, CUSTOM_SKINS + id + ".png", 2, color)) skins.registered[key] = 2;
        }).catch(function () { coreRegister(null, s, CUSTOM_SKINS + id + ".png", 2, 0); });
      }
      return;
    }
    var f = skins.book.free[s.toLowerCase()];
    if (f) { if (coreRegister(s.toLowerCase(), null, f.url, f.showName ? 0 : 1, null)) skins.registered[key] = 2; }
    else skins.registered[key] = 3; // no skin for this name
  }

  var latin1 = function (b) { var s = ""; for (var i = 0; i < b.length; i++) s += String.fromCharCode(b[i]); return s; };
  function onCell(skinBytes, nameBytes) {
    if (skinBytes && skinBytes.length) ensureSkin("skin", latin1(skinBytes));
    if (nameBytes && nameBytes.length && nameBytes.length <= 24) ensureSkin("name", pbStr(nameBytes));
  }

  // --------------------------------------------------------------- account
  var acct = api.account = { provider: null, token: null, user: null, xpTable: null };
  var AUTH_KEY = "late2016_auth";

  function inflate(u8) {
    if (typeof DecompressionStream === "undefined") return Promise.reject(new Error("no DecompressionStream"));
    var ds = new DecompressionStream("deflate");
    var stream = new Blob([u8]).stream().pipeThrough(ds);
    return new Response(stream).arrayBuffer().then(function (b) { return new Uint8Array(b); });
  }

  function sendAccount(payload) {
    var s = state.socket;
    if (!s || s.readyState !== 1 || !s._t.ready) return false;
    s._ws.send(s._t.sendApp(payload));
    return true;
  }

  // Disconnect reason 3: the same account logged in on another socket (e.g. a second tab).
  // Both tabs would keep reconnecting and kicking each other, so this one stays a guest
  // until the user logs in here again.
  function onLoggedInElsewhere() {
    acct.kicked = true;
    var $ = window.jQuery; if (!$) return;
    $("#helloContainer").attr("data-logged-in", "0").attr("data-has-account-data", "0");
    $(".agario-profile-name").text("Logged in on another tab");
    $(".agario-profile-picture").attr("src", "mc/img/profilepic_guest.png");
  }

  function sendLogin() {
    if (!acct.token || !acct.provider || acct.kicked) return;
    if (sendAccount(Account.loginRequest(acct.provider, acct.token))) log("login sent (" + acct.provider + ")");
  }

  function onAccountMessage(payload) {
    Account.openEnvelope(payload, inflate).then(function (req) {
      if (!req || !req[1]) return;
      var type = req[1][0];
      if (type === 11) {
        var u = Account.parseLoginResponse(req);
        if (u) { acct.user = u; showProfile(u); log("logged in as", u.name, "level", u.level); }
      } else if (type === 30) {
        var ping = pbDecode(req[30][0]);
        sendAccount(Account.pong(ping[1] ? ping[1][0] : 0));
      } else if (type === 20) {
        var d = req[20] ? pbDecode(req[20][0]) : {};
        var reason = d[1] ? d[1][0] : 0;
        console.warn("[late2016] account server disconnect, reason", reason);
        if (reason === 3) onLoggedInElsewhere();
      } else log("account message type", type);
    }).catch(function (e) { console.warn("[late2016] account message", e); });
  }

  function xpNeeded(level) {
    var t = acct.xpTable;
    if (!t) return 0;
    for (var i = 0; i < t.length; i++) if (t[i].level === level) return t[i].xpToNextLevel;
    return 0;
  }

  function showProfile(u) {
    var $ = window.jQuery; if (!$) return;
    var need = xpNeeded(u.level) || Math.max(u.xp, 1);
    $("#helloContainer").attr("data-has-account-data", "1").attr("data-logged-in", "1");
    $(".agario-profile-panel .progress-bar-star").text(u.level);
    $(".agario-exp-bar .progress-bar-text").text(u.xp + "/" + need + " XP");
    $(".agario-exp-bar .progress-bar").css("width", Math.min(88, 88 * u.xp / need).toFixed(2) + "%");
    $(".agario-profile-name").text(u.name || "Player");
    var pic = u.avatar || acct.picture;
    if (pic) $(".agario-profile-picture").attr("src", pic);
  }

  function setToken(provider, token, picture) {
    if (!token) return;
    acct.provider = provider; acct.token = token; acct.kicked = false;
    if (picture) acct.picture = picture;
    try { localStorage.setItem(AUTH_KEY, provider); } catch (e) {}
    sendLogin();
  }

  function clearLogin() {
    acct.provider = acct.token = acct.user = acct.picture = null;
    try { localStorage.removeItem(AUTH_KEY); } catch (e) {}
    var $ = window.jQuery;
    if ($) {
      $("#helloContainer").attr("data-logged-in", "0").attr("data-has-account-data", "0");
      $(".agario-profile-name").text("Guest");
      $(".agario-profile-picture").attr("src", "mc/img/profilepic_guest.png");
    }
  }

  // The 2016 page's own login code targets dead APIs (Facebook Graph v2.2, Google+).
  // These properties make window.facebookLogin / fbAsyncInit / gapiAsyncInit ours,
  // and wrap window.logout, whatever main_out.js assigns later.
  function own(name, value, wrapSetter) {
    var stored = null;
    Object.defineProperty(window, name, {
      configurable: true,
      get: function () { return wrapSetter ? function () { value.apply(this, arguments); if (stored) return stored.apply(this, arguments); } : value; },
      set: function (v) { stored = v; }
    });
  }

  var savedProvider = null;
  try { savedProvider = localStorage.getItem(AUTH_KEY); } catch (e) {}

  // Facebook
  own("fbAsyncInit", function () {
    var FB = window.FB;
    FB.init({ appId: String(window.EnvConfig && EnvConfig.fb_app_id || "677505792353827"), cookie: true, xfbml: false, status: true, version: "v3.2" });
    if (savedProvider === "facebook") FB.getLoginStatus(onFacebook);
  });
  function onFacebook(r) {
    if (r && r.status === "connected" && r.authResponse) {
      setToken("facebook", r.authResponse.accessToken, "https://graph.facebook.com/" + r.authResponse.userID + "/picture?width=180&height=180");
    } else if (savedProvider === "facebook") clearLogin();
  }
  own("facebookLogin", function () {
    if (!window.FB) { alert("Facebook didn't load. Check that it isn't blocked (adblock, privacy mode) and reload."); return; }
    window.FB.login(onFacebook, { scope: "public_profile" });
  });

  // Google (gapi.auth2, like today's agar.io)
  var auth2 = null, gapiStarted = false;
  own("gapiAsyncInit", function () {
    if (gapiStarted) return; // the fallback loader may call it a second time
    gapiStarted = true;
    window.gapi.load("auth2", function () {
      auth2 = window.gapi.auth2.init({
        client_id: (window.EnvConfig && EnvConfig.gplus_client_id) || "686981379285-oroivr8u2ag1dtm3ntcs6vi05i3cpv0j.apps.googleusercontent.com",
        cookie_policy: "single_host_origin", scope: "profile"
      });
      auth2.then(function () {
        if (savedProvider === "google" && auth2.isSignedIn.get()) onGoogle(auth2.currentUser.get());
      }, function (e) { console.warn("[late2016] Google init failed", e); });
    });
  });
  function onGoogle(user) {
    if (!user || !user.isSignedIn()) return;
    var ar = user.getAuthResponse(true), prof = user.getBasicProfile();
    setToken("google", ar && ar.id_token, prof && prof.getImageUrl());
  }
  document.addEventListener("click", function (e) {
    var t = e.target && e.target.closest && e.target.closest("#gplusLogin");
    if (!t) return;
    e.stopImmediatePropagation(); e.preventDefault();
    if (!auth2) { alert("Google didn't load yet. Wait a moment and try again."); return; }
    auth2.signIn().then(onGoogle, function (err) { if (err && err.error !== "popup_closed_by_user") console.warn("[late2016] Google sign-in", err); });
  }, true);
  // main_out.js loads gapi itself; load it only if it didn't even start to
  setTimeout(function () {
    if ((window.gapi && window.gapi.load) || document.querySelector('script[src*="apis.google.com/js/"]')) return;
    var s = document.createElement("script");
    s.src = "https://apis.google.com/js/platform.js?onload=gapiAsyncInit"; s.async = true;
    document.head.appendChild(s);
  }, 4000);

  // runs before main_out.js's own logout, which then does MC.doLogout() + MC.reconnect():
  // the server keeps a login for the socket's lifetime, so the new socket is a guest session
  own("logout", function () {
    try { if (acct.provider === "facebook" && window.FB) window.FB.logout(function () {}); } catch (e) {}
    try { if (acct.provider === "google" && auth2) auth2.signOut(); } catch (e2) {}
    clearLogin();
  }, true);

  // From the 2nd death on, the 2016 stats screen asks for a full-screen ad (requestAds)
  // and waits for it to end; with no ad code that left the menu stuck. Report it done.
  window.requestAds = function () {
    setTimeout(function () { try { window.MC.notifyFullscreenAdFinished(); } catch (e) {} }, 0);
  };

  // "Create party" always makes a new one (otherwise a reconnect in party mode reuses the current token)
  document.addEventListener("click", function (e) {
    var t = e.target && e.target.closest;
    if (!t) return;
    if (e.target.closest("#create-party-btn")) state.partyToken = null;
    if (e.target.closest("#cancel-party-btn")) {
      state.partyToken = null;
      // Opened through a party link, the 2016 page never picked a region, and its
      // reconnect() does nothing without one: we'd stay on the party server.
      setTimeout(function () {
        try {
          if (window.MC && !MC.getRegion()) {
            var r = null;
            try { r = localStorage.getItem("location"); } catch (e2) {}
            MC.setRegion(r || state.region || "EU-London");
          }
        } catch (e3) { console.warn("[late2016] leaving party", e3); }
      }, 0);
    }
  }, true);

  // ---- the 2016 shop/coins/boosts need Miniclip's 2016 backend: hide them instead of a
  // panel stuck on "Connecting". Skins still work in game (equipped skin comes from the account).
  (function () {
    var css = document.createElement("style");
    // (the 2016 ad slots stay empty too)
    css.textContent = ".agario-panel-freecoins,.agario-shop-panel,.agario-wallet-container,#advertisement,#adsBottom{display:none!important}" +
      // today's XP numbers (e.g. 328366/500000) don't fit the 2016 bar at its font size
      ".agario-exp-bar .progress-bar-text{font-size:11px;letter-spacing:-.2px;white-space:nowrap}";
    (document.head || document.documentElement).appendChild(css);
  })();

  // ---- keep the page on /late2016 (the 2016 party UI rewrites the URL to "/#TOKEN")
  // URLs are made absolute: relative ones would resolve against <base> (the asset host).
  var PAGE_PATH = location.pathname;
  ["replaceState", "pushState"].forEach(function (m) {
    var orig = history[m];
    history[m] = function (st, title, url) {
      if (typeof url === "string" && !/^[a-z]+:/i.test(url)) {
        var rest = url.charAt(0) === "/" ? url.slice(1) : url;   // "/#TOKEN" -> "#TOKEN", "/" -> ""
        if (rest && rest.charAt(0) !== "#" && rest.charAt(0) !== "?") rest = "#" + rest.replace(/^#/, "");
        url = location.origin + PAGE_PATH + rest;
      }
      return orig.call(this, st, title, url);
    };
  });

  // ---- jQuery ajax interception (installed as soon as jQuery exists)
  function patchAjax($) {
    if (!$ || !$.ajax || $.ajax.__late) return;
    var orig = $.ajax;
    function reply(opts, promise) {
      var d = $.Deferred();
      promise.then(function (v) {
        if (opts.success) opts.success(v, "success", {}); d.resolve(v);
      }, function (e) {
        console.warn("[late2016]", e);
        if (opts.error) opts.error({ status: 0 }, "error", e); d.reject(e);
      });
      return d.promise();
    }
    $.ajax = function (url, opts) {
      if (typeof url === "object") { opts = url; url = opts.url; }
      opts = opts || {};
      url = String(url || "");
      if (/\/findServer$/.test(url) && document.hidden) {
        // In a background tab the core stops sending, the server drops the idle socket after
        // a few seconds and the UI would reconnect right away, again and again. Wait to be visible.
        var self = this, args = arguments;
        var d0 = $.Deferred();
        var onVis = function () {
          if (document.hidden) return;
          document.removeEventListener("visibilitychange", onVis);
          $.ajax.apply(self, args).then(d0.resolve, d0.reject);
        };
        document.addEventListener("visibilitychange", onVis);
        log("findServer deferred until the tab is visible");
        return d0.promise();
      }
      if (/\/findServer$/.test(url)) {
        var rm = splitRegionMode(opts.data);
        state.region = rm.region; state.mode = rm.mode;
        log("findServer", rm.region, rm.mode);
        if (rm.mode === ":party" && state.partyToken) {
          // reconnect inside the current party (e.g. after death or a dropped socket)
          var cur = state.partyToken;
          return reply(opts, masterPost("v4/getToken", bouncerBody(rm.region, ":party", cur)).then(function (g) {
            state.endpoint = endpointOf(g);
            return { ip: state.endpoint, token: cur };
          }));
        }
        if (rm.mode === ":party") {
          // create a party: token from createToken, endpoint from getToken
          return reply(opts, masterPost("v4/createToken", bouncerBody(rm.region + ":party", "")).then(function (j) {
            if (!j.token) throw new Error("createToken: " + JSON.stringify(j));
            return masterPost("v4/getToken", bouncerBody(rm.region, ":party", j.token)).then(function (g) {
              state.endpoint = endpointOf(g); state.partyToken = j.token;
              return { ip: state.endpoint, token: j.token };
            });
          }));
        }
        state.partyToken = null;
        return reply(opts, masterPost("v4/findServer", bouncerBody(rm.region, rm.mode)).then(function (j) {
          state.endpoint = endpointOf(j);
          return { ip: state.endpoint, token: null };
        }));
      }
      if (/\/getToken$/.test(url)) { // join a party; 2016 UI expects "host\n..." text
        var tok = decodeURIComponent(String(opts.data || "")).replace(/^.*#/, "").trim().toUpperCase();
        var region = state.region;
        try { region = (window.MC && MC.getRegion && MC.getRegion()) || localStorage.getItem("location") || region; } catch (e) {}
        return reply(opts, masterPost("v4/getToken", bouncerBody(region, ":party", tok)).then(function (g) {
          if (g.status && g.status !== "ok") throw new Error("getToken: " + g.status);
          state.endpoint = endpointOf(g); state.partyToken = tok; state.mode = ":party";
          return state.endpoint + "\n";
        }));
      }
      if (/\/info$/.test(url)) {
        return reply(opts, fetch(CFG.master + "/info").then(function (r) { return r.json(); }));
      }
      if (/gc\.agar\.io/.test(url)) return reply(opts, Promise.resolve(countryFromLocale() + " "));
      if (/getLatestID|\/elections\//.test(url)) return reply(opts, Promise.reject(new Error("not available: " + url)));
      return orig.apply(this, arguments);
    };
    $.ajax.__late = true;
  }

  // ---- WebSocket replacement used by the 2016 core
  var RealWS = window.WebSocket;

  function LateSocket(url) {
    var self = this;
    this.url = url; this.protocol = ""; this.extensions = ""; this.bufferedAmount = 0;
    this.binaryType = "arraybuffer"; this.readyState = 0;
    this.onopen = this.onmessage = this.onclose = this.onerror = null;
    this._ls = {};
    var ep = state.endpoint;
    var t = this._t = new Translator(ep);
    t.onCaptcha = function () {
      console.warn("[late2016] server asked for a captcha (session rejected).");
    };
    t.onCell = onCell;
    t.onApp = onAccountMessage;
    t.onReady = function (res) {
      if (acct.token && !acct.kicked) { res.toServer.push(t.sendApp(Account.loginRequest(acct.provider, acct.token))); log("login sent (" + acct.provider + ")"); }
    };
    state.socket = this;
    var full = "wss://" + ep + (state.partyToken ? "?party_id=" + encodeURIComponent(state.partyToken) : "");
    log("connect", full);
    var ws = this._ws = new RealWS(full);
    ws.binaryType = "arraybuffer";
    ws.onopen = function () {
      Translator.handshake().forEach(function (p) { ws.send(p); });
      self.readyState = 1;
      self._fire("open", { type: "open" });
    };
    ws.onmessage = function (e) {
      var out;
      try { out = t.fromServer(e.data); } catch (err) { console.warn("[late2016] rx error", err); return; }
      for (var i = 0; i < out.toServer.length; i++) ws.send(out.toServer[i]);
      for (var j = 0; j < out.toCore.length; j++) {
        var b = out.toCore[j];
        self._fire("message", { type: "message", data: b.buffer.byteLength === b.length ? b.buffer : b.slice().buffer });
      }
    };
    ws.onerror = function () { self._fire("error", { type: "error" }); };
    ws.onclose = function (e) {
      self.readyState = 3;
      log("closed", e.code, e.reason, JSON.stringify(t.stats));
      self._fire("close", { type: "close", code: e.code, reason: e.reason, wasClean: e.wasClean });
    };
  }
  LateSocket.CONNECTING = 0; LateSocket.OPEN = 1; LateSocket.CLOSING = 2; LateSocket.CLOSED = 3;
  LateSocket.prototype.send = function (data) {
    if (this.readyState !== 1) return;
    var u8 = data instanceof ArrayBuffer ? new Uint8Array(data)
      : new Uint8Array(data.buffer, data.byteOffset || 0, data.byteLength);
    var out = this._t.fromCore(u8);
    for (var i = 0; i < out.toServer.length; i++) this._ws.send(out.toServer[i]);
  };
  LateSocket.prototype.close = function (c, r) { this.readyState = 2; try { this._ws.close(c, r); } catch (e) {} };
  LateSocket.prototype.addEventListener = function (t, fn) { (this._ls[t] = this._ls[t] || []).push(fn); };
  LateSocket.prototype.removeEventListener = function (t, fn) {
    var a = this._ls[t]; if (!a) return; var i = a.indexOf(fn); if (i >= 0) a.splice(i, 1);
  };
  LateSocket.prototype._fire = function (t, ev) {
    var h = this["on" + t];
    if (typeof h === "function") { try { h.call(this, ev); } catch (e) { console.error(e); } }
    var a = this._ls[t]; if (a) for (var i = 0; i < a.length; i++) { try { a[i].call(this, ev); } catch (e2) { console.error(e2); } }
  };

  window.WebSocket = function (url, protocols) {
    // Only game sockets dialled after our findServer go through the translator.
    if (state.endpoint && /^wss?:\/\//.test(url) && !/miniclippt\.com/.test(url)) return new LateSocket(url);
    return protocols === undefined ? new RealWS(url) : new RealWS(url, protocols);
  };
  window.WebSocket.prototype = RealWS.prototype;
  window.WebSocket.CONNECTING = 0; window.WebSocket.OPEN = 1; window.WebSocket.CLOSING = 2; window.WebSocket.CLOSED = 3;

  // ---- core glue: no integrity checks (they expect 2016 servers)
  var coreTimer = setInterval(function () {
    var core = window.core;
    if (!core || typeof core.connect !== "function" || core.connect.__late) return;
    var origConnect = core.connect.bind(core);
    core.connect = function (url) {
      try { core.disableIntegrityChecks(true); } catch (e) {}
      return origConnect(url);
    };
    core.connect.__late = true;
    clearInterval(coreTimer);
  }, 100);

  // ---- the core calls window.MC.* from inside packet handling; an exception there
  // (the 2016 UI reads its shop/promo config, which no longer exists) would abort
  // the packet. Guard every MC method, and finish the death flow by hand.
  var mcTimer = setInterval(function () {
    var mc = window.MC;
    if (!mc || typeof mc.onPlayerDeath !== "function" || mc.__lateGuarded) return;
    mc.__lateGuarded = true;
    clearInterval(mcTimer);
    for (var k in mc) {
      if (typeof mc[k] !== "function" || k === "constructor") continue;
      (function (name, fn) {
        mc[name] = function () {
          try { return fn.apply(mc, arguments); }
          catch (e) {
            console.warn("[late2016] MC." + name + " failed:", e && e.message);
            if (name === "onPlayerDeath") { // the stats screen never opened
              try { if (window.storageInfo == null && window.createDefaultStorage) window.createDefaultStorage(); } catch (e2) {}
              try { mc.showStatsDialog(); } catch (e3) { console.warn("[late2016] showStatsDialog", e3 && e3.message); }
            }
          }
        };
      })(k, mc[k]);
    }
  }, 50);

  // Fallback for ?late_gates=1 (see README).
  if (/[?&]late_gates=1/.test(location.search)) {
    setInterval(function () {
      var Mo = window.Module;
      if (!Mo || !Mo.HEAP32 || !state.socket || state.socket.readyState !== 1) return;
      if (Mo.HEAP32[676] !== 3) Mo.HEAP32[676] = 3;
      if (Mo.HEAPU8[82] !== 1) Mo.HEAPU8[82] = 1;
    }, 500);
  }

  // The 2016 core aborts on startup growth with the default 64MB heap.
  window.Module = window.Module || {};
  window.Module.TOTAL_MEMORY = 268435456;

  loadSkinConfig(); // skins + XP table

  patchAjax(window.jQuery);
  var ajaxTimer = setInterval(function () { if (window.jQuery) { patchAjax(window.jQuery); clearInterval(ajaxTimer); } }, 20);
})(typeof self !== "undefined" ? self : this);
