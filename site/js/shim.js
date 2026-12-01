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
    version: "0.9.18", // shown next to the FPS counter; a test checks it matches manifest.json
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
  Reader.prototype.i32 = function () { var r = this.v.getInt32(this.p, true); this.p += 4; return r; };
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
    // Public servers give each player a different colour on each connection: with colorFor set
    // (pid, rgb) -> the colour all connections use, a player's cells get that one, and so does
    // its ejected mass (no player id; matched by this connection's colour for that player).
    this.colorFor = null;
    this.colorMap = {};      // "r,g,b" as this connection sees a player -> the shared colour
    this.border = null;      // [minX, minY, maxX, maxY], as the server sends it
    // Today's server moves the whole map by a random amount per connection (the border is
    // [-7071,-7071,7071,7071] plus an offset). With normalize on, everything goes to the core
    // centred on the map's middle (and the mouse goes back by the same amount), so two
    // connections to one server (multibox) share one frame. Cells before the border are dropped.
    this.normalize = false;
    this.off = null;         // { x, y }: map centre in this connection's coordinates
    // From this connection's frame to the common one (see xfPt). In parties the server only shifts
    // the map, so it comes from the border (centred). On public servers (FFA, Teams, Experimental)
    // it also mirrors it, per connection: a connection with calibrate set waits (its packets go
    // out in its own frame, xf null) until its frame is found by comparing what it sees with what
    // connections already in the common frame see (fitFrames), then setXf.
    this.xf = null;
    this.calibrate = false;
    this.camRaw = null; this.viewRaw = null;
    this.stats = { in: {}, out: {}, dropIn: {}, dropOut: {} };
  }

  // shift the x/y of every cell in a 2016-format cell update (in place)
  function shiftCells(u8, dx, dy) {
    var r = new Reader(u8, 1), dv = r.v;
    var eat = r.u16();
    r.p += eat * 8;
    while (r.left() >= 4) {
      var id = r.u32(); if (!id) break;
      dv.setInt32(r.p, dv.getInt32(r.p, true) + dx, true);
      dv.setInt32(r.p + 4, dv.getInt32(r.p + 4, true) + dy, true);
      r.p += 10;
      var fl = r.u8();
      if (fl & 0x80) r.p++;
      if (fl & 0x02) r.p += 3;
      if (fl & 0x04) r.strBytes();
      if (fl & 0x08) r.strBytes();
    }
    return u8;
  }

  // A connection's frame -> the common one: X = sx*(a*x + b*y) + tx, Y = sy*(c*x + d*y) + ty, with
  // [a b; c d] one of the 8 flips / quarter turns, (sx, sy) a scale per axis and (tx, ty) the shift.
  // Today's public servers mirror the map per connection (seen: X and Y flipped, or one of them)
  // and stretch it a little (up to ~0.5% per axis: the border isn't 14142 wide there); parties only
  // shift it.
  function xfPt(xf, x, y) { var sx = xf.sx || 1, sy = xf.sy || 1; return [sx * (xf.a * x + xf.b * y) + xf.tx, sy * (xf.c * x + xf.d * y) + xf.ty]; }
  function xfInv(xf, X, Y) { var x = (X - xf.tx) / (xf.sx || 1), y = (Y - xf.ty) / (xf.sy || 1); return [xf.a * x + xf.c * y, xf.b * x + xf.d * y]; }
  function xfRect(xf, r) {
    var p = xfPt(xf, r[0], r[1]), q = xfPt(xf, r[2], r[3]);
    return [Math.min(p[0], q[0]), Math.min(p[1], q[1]), Math.max(p[0], q[0]), Math.max(p[1], q[1])];
  }
  // the x/y of every cell in a 2016-format cell update into the common frame (in place)
  function xfCells(u8, xf) {
    var r = new Reader(u8, 1), dv = r.v;
    var eat = r.u16();
    r.p += eat * 8;
    while (r.left() >= 4) {
      var id = r.u32(); if (!id) break;
      var q = xfPt(xf, dv.getInt32(r.p, true), dv.getInt32(r.p + 4, true));
      dv.setInt32(r.p, Math.round(q[0]), true);
      dv.setInt32(r.p + 4, Math.round(q[1]), true);
      r.p += 10;
      var fl = r.u8();
      if (fl & 0x80) r.p++;
      if (fl & 0x02) r.p += 3;
      if (fl & 0x04) r.strBytes();
      if (fl & 0x08) r.strBytes();
    }
    return u8;
  }
  // a core packet from a connection's own frame into the common one, in place (16 cells,
  // 17 camera, 64 border); others are left alone
  function xfPacket(u8, xf) {
    var op = u8[0], dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
    if (op === 16) xfCells(u8, xf);
    else if (op === 17 && u8.length >= 9) {
      var c = xfPt(xf, dv.getFloat32(1, true), dv.getFloat32(5, true));
      dv.setFloat32(1, c[0], true); dv.setFloat32(5, c[1], true);
    } else if (op === 64 && u8.length >= 33) {
      var r = xfRect(xf, [dv.getFloat64(1, true), dv.getFloat64(9, true), dv.getFloat64(17, true), dv.getFloat64(25, true)]);
      dv.setFloat64(1, r[0], true); dv.setFloat64(9, r[1], true); dv.setFloat64(17, r[2], true); dv.setFloat64(25, r[3], true);
    }
    return u8;
  }
  // The frame of a connection from what it sees: food (it doesn't move) seen by it, in its own
  // frame (raw), and by connections in the common frame (known), [{x, y, size}]. For each of the 8
  // orientations, the shifts that bring food of the same size together are counted (25-unit
  // bins): the right orientation puts hundreds in one bin, the others a handful. Taken when the
  // best has at least min matches and three times the next orientation's; the shift is then the
  // mean of those pairs. scale (optional): (a, b, c, d) -> [sx, sy], from the borders' sizes.
  // Returns an xf or null.
  var XF_MATS = [[1, 0, 0, 1], [-1, 0, 0, 1], [1, 0, 0, -1], [-1, 0, 0, -1], [0, 1, 1, 0], [0, -1, 1, 0], [0, 1, -1, 0], [0, -1, -1, 0]];
  function fitFrames(known, raw, min, scale) {
    var bySize = {}, i, k;
    for (i = 0; i < known.length; i++) (bySize[known[i].size] || (bySize[known[i].size] = [])).push(known[i]);
    var best = null, second = 0;
    for (var mi = 0; mi < XF_MATS.length; mi++) {
      var m = XF_MATS[mi], hist = new Map(), top = 0, topX = 0, topY = 0;
      var sc = scale ? scale(m[0], m[1], m[2], m[3]) : [1, 1];
      for (i = 0; i < raw.length; i++) {
        var p = raw[i], px = sc[0] * (m[0] * p.x + m[1] * p.y), py = sc[1] * (m[2] * p.x + m[3] * p.y);
        for (var ds = -1; ds <= 1; ds++) {
          var list = bySize[p.size + ds]; if (!list) continue;
          for (k = 0; k < list.length; k++) {
            var kx = Math.round((list[k].x - px) / 25), ky = Math.round((list[k].y - py) / 25), key = kx * 65536 + ky;
            var n = (hist.get(key) || 0) + 1; hist.set(key, n);
            if (n > top) { top = n; topX = kx; topY = ky; }
          }
        }
      }
      if (!best || top > best.n) { if (best) second = Math.max(second, best.n); best = { mi: mi, n: top, bx: topX, by: topY }; }
      else second = Math.max(second, top);
    }
    if (!best || best.n < (min || 20) || best.n < second * 3) return null;
    // the shift: mean of the pairs in the winning bin
    var bm = XF_MATS[best.mi], bx = best.bx, by = best.by, bs = scale ? scale(bm[0], bm[1], bm[2], bm[3]) : [1, 1];
    var sx = 0, sy = 0, cnt = 0;
    for (i = 0; i < raw.length; i++) {
      var q = raw[i], qx = bs[0] * (bm[0] * q.x + bm[1] * q.y), qy = bs[1] * (bm[2] * q.x + bm[3] * q.y);
      for (var d2 = -1; d2 <= 1; d2++) {
        var l2 = bySize[q.size + d2]; if (!l2) continue;
        for (k = 0; k < l2.length; k++) {
          var dx = l2[k].x - qx, dy = l2[k].y - qy;
          if (Math.abs(dx - bx * 25) <= 25 && Math.abs(dy - by * 25) <= 25) { sx += dx; sy += dy; cnt++; }
        }
      }
    }
    if (!cnt) return null;
    return { a: bm[0], b: bm[1], c: bm[2], d: bm[3], sx: bs[0], sy: bs[1], tx: Math.round(sx / cnt), ty: Math.round(sy / cnt), n: best.n, next: second };
  }

  Translator.prototype.setXf = function (xf) {
    this.xf = xf;
    if (this.camRaw) this.cam = xfPt(xf, this.camRaw[0], this.camRaw[1]);
    if (this.viewRaw) this.view = xfRect(xf, this.viewRaw);
  };
  // the map in the common frame (null until known)
  Translator.prototype.normBorder = function () { return this.border && this.xf ? xfRect(this.xf, this.border) : null; };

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
        if (this.normalize && this.xf) { // back to this connection's frame
          var mv = new DataView(u8.buffer);
          var rp = xfInv(this.xf, mv.getInt32(1, true), mv.getInt32(5, true));
          mv.setInt32(1, Math.round(rp[0]), true);
          mv.setInt32(5, Math.round(rp[1]), true);
        }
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
      case 16: {
        if (this.normalize && !this.xf && !this.calibrate) { this._count(this.stats.dropIn, "16noborder"); return; }
        var cu = this._cells(u8);
        if (this.normalize && this.xf) xfCells(cu, this.xf);
        res.toCore.push(cu);
        return;
      }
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
      case 17: { // camera (spectating): f32 x, f32 y, f32 zoom
        var cam = new Uint8Array(u8);
        if (this.normalize && !this.xf && !this.calibrate) return;
        if (cam.length >= 9) {
          var cd = new DataView(cam.buffer);
          this.camRaw = [cd.getFloat32(1, true), cd.getFloat32(5, true)]; this.camAt = Date.now();
          if (this.normalize && this.xf) {
            var cp = xfPt(this.xf, this.camRaw[0], this.camRaw[1]);
            cd.setFloat32(1, cp[0], true); cd.setFloat32(5, cp[1], true);
            this.cam = cp;
          } else this.cam = this.normalize ? null : this.camRaw.slice();
        }
        res.toCore.push(cam);
        return;
      }
      case 50: res.toCore.push(this._teams(u8)); return;
      case 64: { // border (or, while playing, a view rect we don't need)
        if (u8.length < 33) return;
        var dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
        var b = [dv.getFloat64(1, true), dv.getFloat64(9, true), dv.getFloat64(17, true), dv.getFloat64(25, true)];
        var w = b[2] - b[0], h = b[3] - b[1];
        var isBorder = !this.border ? (w > 5000 && h > 5000 && Math.abs(w - h) < w * 0.05)
          : (Math.abs(w - (this.border[2] - this.border[0])) < 1 && Math.abs(h - (this.border[3] - this.border[1])) < 1);
        if (!isBorder) {
          // while playing: the part of the map this connection is sent (in our frame); the full
          // map mode leaves those cells to this connection
          this.viewRaw = b; this.viewAt = Date.now();
          this.view = !this.normalize ? b.slice() : this.xf ? xfRect(this.xf, b) : null;
          this._count(this.stats.dropIn, "64view");
          return;
        }
        this.border = b;
        this.off = { x: Math.round((b[0] + b[2]) / 2), y: Math.round((b[1] + b[3]) / 2) };
        if (this.normalize && !this.xf && !this.calibrate) this.xf = { a: 1, b: 0, c: 0, d: 1, tx: -this.off.x, ty: -this.off.y };
        var bo = new Uint8Array(u8.subarray(0, 33));
        if (this.normalize && this.xf) xfPacket(bo, this.xf);
        res.toCore.push(bo);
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
    var named = this.namedOwn;
    var nick = this.nick && utf8enc ? utf8enc.encode(this.nick) : null;
    var own = this.ownIds;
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
      if (ext & 0x04) {
        // the cell's player id: every player's cells carry it (in parties at least), so it's ours
        // only on our own cells; on the others it names that player on the leaderboard
        var pid = new DataView(u8.buffer, u8.byteOffset).getUint32(r.p, true);
        needsRewrite = true; r.p += 4;
        if (own.indexOf(id) >= 0) this.playerId = pid;
        else if (name && name.length) this.lbNames[pid] = name.slice();
      }
      if (nick && !name && !named[id] && own.indexOf(id) >= 0) needsRewrite = true;
      if (this.colorFor && (fl & 0x22) === 0x22) needsRewrite = true; // ejected mass with its colour
      if (hook && (skin || name)) hook(skin, name);
    }
    if (own.length) this._pruneOwn(u8, eat, r.p);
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
      var rgb = null;
      if (this.colorFor && (flags & 0x02)) {
        var raw = u8[mid] + "," + u8[mid + 1] + "," + u8[mid + 2];
        if (ex & 0x04) {
          var cpid = new DataView(u8.buffer, u8.byteOffset).getUint32(end, true);
          rgb = this.colorFor(cpid, u8.slice(mid, mid + 3));
          this.colorMap[raw] = rgb;
        } else if (flags & 0x20) rgb = this.colorMap[raw] || null;
      }
      if (rgb) { w.bytes(rgb); w.bytes(u8.subarray(mid + 3, nameStart)); } // the shared colour, skin
      else w.bytes(u8.subarray(mid, nameStart));                           // rgb, skin
      if (inject) { w.bytes(nick); w.u8(0); } else w.bytes(u8.subarray(nameStart, end));
    }
    w.bytes(u8.subarray(r.p)); // u16 removal count + ids
    return w.out();
  };

  // Own cells that were eaten (merges included) or removed aren't ours any more.
  // The 2016 leaderboard draws an entry in red when its id is one of our live cells.
  // removalPos: right after the cell list's 0 terminator (u16 count, u32 ids).
  Translator.prototype._pruneOwn = function (u8, eat, removalPos) {
    var dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength), gone = {}, any = false, i;
    for (i = 0; i < eat; i++) { gone[dv.getUint32(3 + i * 8 + 4, true)] = 1; any = true; }
    if (removalPos + 2 <= u8.length) {
      var n = dv.getUint16(removalPos, true);
      for (i = 0; i < n && removalPos + 2 + i * 4 + 4 <= u8.length; i++) { gone[dv.getUint32(removalPos + 2 + i * 4, true)] = 1; any = true; }
    }
    if (any) this.ownIds = this.ownIds.filter(function (id) { return !gone[id]; });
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

  // 53 -> 49: u32 count, then (u32 flags, name\0) per entry.
  // The 2016 core keeps that first word as it comes and draws the entry red when bit 0 is set
  // (agario.core: entry & 1): it's a "this is you" flag, not an id. Sending a cell id there made
  // our entry red only when the id happened to be odd.
  // 54 (party servers) is the same list after 2 more bytes (01 00); read from byte 1 they became two
  // empty entries ("An unnamed cell") on top and pushed everyone, our red entry too, two places down.
  Translator.prototype._leaderboard = function (u8) {
    var r = new Reader(u8, u8[0] === 54 ? 3 : 1), entries = [];
    while (r.left() > 0) {
      var fl = r.u8(), name = null, id = 0;
      if (fl & 0x02) name = r.strBytes();
      if (fl & 0x04) { if (r.left() < 4) break; id = r.u32(); }
      // us: flagged 0x08, or (seen on today's servers) just our player id (ext & 0x04 bytes on our cells)
      var me = (fl & 0x08) || (id && this.playerId && id === this.playerId);
      if (me) {
        name = utf8enc ? utf8enc.encode(this.nick) : [];
      } else if (fl & 0x04) {
        if (name) this.lbNames[id] = name; else name = this.lbNames[id];
        // multibox: the other connection's player is us too (its server flags it, this one doesn't)
        if (this.lbOther && this.lbOther(id)) me = true;
      }
      entries.push({ name: name || new Uint8Array(0), me: !!me });
    }
    // today's servers send up to 30 entries; the 2016 board showed 10
    entries = entries.slice(0, 10);
    var w = new Writer().u8(49).u32(entries.length);
    for (var i = 0; i < entries.length; i++) w.u32(entries[i].me ? 1 : 0).bytes(entries[i].name).u8(0);
    return w.out();
  };

  // -------------------------------------------------------------- protobuf
  // Minimal protobuf codec for the account messages (opcode 102).
  // encode: fields = [[num, "v"|"s"|"b"|"m", value], ...]  ("m" value = nested fields)
  function pbVarint(out, v) {
    v = Number(v);
    if (v < 0) { // negative int32: 10-byte two's complement
      var lo = v >>> 0, k;
      for (k = 0; k < 4; k++) { out.push((lo & 127) | 128); lo >>>= 7; }
      out.push((lo & 15) | 0x70 | 128);
      for (k = 0; k < 4; k++) out.push(255);
      out.push(1);
      return;
    }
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
      var wallet = {}, skin = null, boosts = [], timed = {};
      (lr[9] || []).forEach(function (b) { var w = Account.walletItem(b); if (w.productId) wallet[w.productId] = w.amount; });
      (lr[10] || []).forEach(function (b) {
        var s = pbDecode(b);
        if (s[2] && s[2][0] === 1) skin = pbStr(s[3] && s[3][0]); // key 1 = selected skin
      });
      (lr[11] || []).forEach(function (b) { boosts.push(Account.boostItem(b)); });
      (lr[12] || []).forEach(function (b) { var t = Account.timedEvent(b); timed[t.eventId] = t.seconds; });
      return {
        userId: pbStr(ui[1] && ui[1][0]),
        name: pbStr(ui[2] && ui[2][0]),
        xp: ui[3] ? ui[3][0] : 0,
        level: ui[4] ? ui[4][0] : 1,
        avatar: pbStr(realm[3] && realm[3][0]),
        wallet: wallet, skin: skin, boosts: boosts, timed: timed,
        stats: lr[8] ? Account.userStats(lr[8][0]) : null
      };
    },
    // User_wallet_item{1 type, 2 productId, 3 amount}
    walletItem: function (b) { var w = pbDecode(b); return { productId: pbStr(w[2] && w[2][0]), amount: w[3] ? w[3][0] : 0 }; },
    // User_boost_item{1 productId, 2 expiresInSeconds}
    boostItem: function (b) { var w = pbDecode(b); return { productId: pbStr(w[1] && w[1][0]), seconds: w[2] ? w[2][0] : 0 }; },
    // User_timed_event{1 eventId, 2 nextAvailableInSeconds}
    timedEvent: function (b) { var w = pbDecode(b); return { eventId: pbStr(w[1] && w[1][0]), seconds: w[2] ? w[2][0] : 0 }; },
    userStats: function (b) {
      var s = pbDecode(b), g = function (n) { return s[n] ? s[n][0] : 0; };
      return { gamesPlayed: g(1), massConsumed: g(2), allTimeScore: g(3), highestMass: g(4), longestTimeAlive: g(5), mostCellsEaten: g(6) };
    },
    // Wallet_updates{2 repeated Product_update{2 User_wallet_item}} -> [{productId, amount}]
    walletUpdates: function (b) {
      return (pbDecode(b)[2] || []).map(function (pu) { var p = pbDecode(pu); return p[2] ? Account.walletItem(p[2][0]) : null; })
        .filter(function (x) { return x && x.productId; });
    },
    equipSkin: function (productId) { // Update_user_settings_request{1 User_setting{1 type string, 2 key 1, 3 value}}
      return Account.envelope(80, [[1, "m", [[1, "v", 1], [2, "v", 1], [3, "s", productId]]]]);
    },
    claimTimed: function (eventId) { return Account.envelope(110, [[1, "s", eventId]]); },
    activateBoost: function (productId) { return Account.envelope(112, [[1, "s", productId]]); }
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
  function SkinBook() { this.byName = {}; this.free = {}; this.byProduct = {}; }
  // Today's config writes colours as 0xRRGGBBAA; the 2016 core takes 0xRRGGBB.
  function skinColor(s) {
    var h = String(s || "").replace(/^0x|^#/i, "");
    var v = parseInt(h, 16) || 0;
    return h.length === 8 ? v >>> 8 : v;
  }
  // config: parsed GameConfiguration.json (gameConfig), base: ".../live/v15/" , manifest: {image -> base id}
  SkinBook.prototype.load = function (config, base, manifest, cid) {
    var url = function (img) { return base + (manifest[img] || cid) + "/" + img; };
    var eq = config["Gameplay - Equippable Skins"] || [];
    // animated skins: the spine file of their idle animation; its .png holds the frames, stage 1
    // first (at 0,0, 512x512, in every one of today's 64 files)
    var spineFile = {};
    (config["Visual - Prod. Spine Animations"] || []).forEach(function (a) {
      if (a && a.action === "idle" && a.productId && a.spineFileName && !spineFile[a.productId]) spineFile[a.productId] = a.spineFileName;
    });
    for (var i = 0; i < eq.length; i++) {
      var s = eq[i];
      if (!s.productId || s.productId === "skin_empty") continue;
      var spine = !s.image || s.image === "uses_spine";
      this.byProduct[s.productId] = { url: spine ? null : url(s.image), color: skinColor(s.cellColor), spine: spine,
        spinePng: spine && spineFile[s.productId] ? url(spineFile[s.productId] + ".png") : null };
      if (spine) continue;
      var reg = s.productId.indexOf("skin_") === 0 ? "%" + s.productId.slice(5) : s.productId;
      this.byName[reg] = { url: url(s.image), color: skinColor(s.cellColor) };
    }
    var fr = config["Gameplay - Free Skins"] || [];
    for (var k = 0; k < fr.length; k++) {
      if (!fr[k].id || !fr[k].image) continue;
      this.free[String(fr[k].id).toLowerCase()] = { url: url(fr[k].image), showName: fr[k].showName !== "NO" };
    }
  };

  // World: what one connection's 2016 core would know, built from the packets the translator
  // produces for the core (2016 format). Multibox uses it to hand the core the other
  // connection's world in one go when switching cells (the core only gets full cell data -
  // colour, skin, name - the first time it sees a cell).
  function World() { this.reset(); this.border = null; this.board = null; this.teams = null; this.tick = 0; }
  World.prototype.reset = function () { this.cells = {}; };
  World.prototype.apply = function (u8) {
    var op = u8[0];
    if (op === 18) { this.reset(); return; }
    if (op === 64) { this.border = new Uint8Array(u8); return; }
    if (op === 49) { this.board = new Uint8Array(u8); return; }
    if (op === 50) { this.teams = new Uint8Array(u8); return; }
    if (op !== 16) return;
    var tick = ++this.tick; // c.t: the last update a cell was in (findGhosts spots frozen ones)
    var r = new Reader(u8, 1), dv = r.v, cells = this.cells;
    var eat = r.u16();
    for (var i = 0; i < eat; i++) { r.p += 4; delete cells[r.u32()]; }
    while (r.left() >= 4) {
      var id = r.u32(); if (!id) break;
      var c = cells[id] || (cells[id] = { flags: 0, rgb: null, skin: null, name: null });
      // the two updates before this one (multibox matches cells across connections by tick)
      c.ppx = c.px; c.ppy = c.py; c.px = c.x; c.py = c.y; c.t = tick;
      c.x = dv.getInt32(r.p, true); c.y = dv.getInt32(r.p + 4, true); c.size = dv.getUint16(r.p + 8, true);
      r.p += 10;
      var fl = r.u8();
      if (fl & 0x80) r.p++;
      c.flags = fl & 0x31; // virus, agitated, ejected mass
      if (fl & 0x02) { c.rgb = u8.slice(r.p, r.p + 3); r.p += 3; }
      if (fl & 0x04) c.skin = r.strBytes().slice();
      if (fl & 0x08) c.name = r.strBytes().slice();
    }
    if (r.left() >= 2) {
      var n = r.u16();
      for (var k = 0; k < n && r.left() >= 4; k++) delete cells[r.u32()];
    }
  };
  // packets that rebuild this world in a core that was just cleared (op 18): border, every
  // cell with its colour/skin/name, then our cells (32), leaderboard / teams pie
  World.prototype.snapshot = function (ownIds) {
    var out = [];
    if (this.border) out.push(new Uint8Array(this.border));
    var w = new Writer().u8(16).u8(0).u8(0), cells = this.cells;
    for (var id in cells) {
      var c = cells[id], fl = c.flags | 0x02 | (c.skin && c.skin.length ? 0x04 : 0) | (c.name && c.name.length ? 0x08 : 0);
      w.u32(+id).u32(c.x | 0).u32(c.y | 0).u8(c.size & 255).u8((c.size >> 8) & 255).u8(fl);
      w.bytes(c.rgb || [128, 128, 128]);
      if (fl & 0x04) w.bytes(c.skin).u8(0);
      if (fl & 0x08) w.bytes(c.name).u8(0);
    }
    w.u32(0).u8(0).u8(0);
    out.push(w.out());
    (ownIds || []).forEach(function (oid) { if (cells[oid]) out.push(new Writer().u8(32).u32(oid).out()); });
    if (this.board) out.push(new Uint8Array(this.board));
    if (this.teams) out.push(new Uint8Array(this.teams));
    return out;
  };
  // where our cells are (average weighted by size), to keep an idle cell still
  World.prototype.center = function (ownIds) {
    var sx = 0, sy = 0, sw = 0;
    for (var i = 0; i < ownIds.length; i++) {
      var c = this.cells[ownIds[i]]; if (!c) continue;
      sx += c.x * c.size; sy += c.y * c.size; sw += c.size;
    }
    return sw ? { x: Math.round(sx / sw), y: Math.round(sy / sw) } : null;
  };

  // Multibox view: both connections' cell updates go to the one 2016 core. Every cell is shown from
  // one connection only (its "owner"): our cells from the connection they belong to, other cells
  // from whichever connection saw them first, until it stops seeing them. With both sending the
  // same cell at their own moments, the core got positions from two clocks: cells jumped back and
  // forth and the mouse felt off. A cell update (2016 format, already applied to worlds[idx]) is
  // rewritten so that:
  // - updates of cells another connection owns are dropped;
  // - a cell the core doesn't know yet goes with its colour/skin/name (from either world: the
  //   server only sends those once per connection);
  // - a cell one connection stops seeing stays while the other connection still sees it.
  // - a cell that died (eaten, or one of ours removed) never goes back to the core: op 32 puts ids on
  //   the core's own-id list for good (until op 20/18), so a late update from the other connection,
  //   or one held back on this one, brought an eaten piece of ours back as ours, frozen, pulling
  //   the camera.
  // known (id -> 1): what the core has; owner (id -> connection): both are updated here.
  // opts (optional): { dead: id -> 1, ownEver: id -> 1 (ids the core got in op 32) }.
  function mergeForCore(u8, idx, worlds, owns, known, owner, opts) {
    var r = new Reader(u8, 1), w = new Writer().u8(16), i, other = worlds[1 - idx];
    var dead = opts && opts.dead, ownEver = (opts && opts.ownEver) || {};
    function ownerOf(id) {
      if (owns[idx] && owns[idx].indexOf(id) >= 0) return (owner[id] = idx);
      if (owns[1 - idx] && owns[1 - idx].indexOf(id) >= 0) return (owner[id] = 1 - idx);
      var o = owner[id];
      if (o === undefined || !worlds[o] || !worlds[o].cells[id]) o = owner[id] = idx;
      return o;
    }
    var eat = r.u16();
    w.u8(eat & 255).u8(eat >> 8);
    for (i = 0; i < eat; i++) {
      var eater = r.u32(), eaten = r.u32();
      w.u32(eater).u32(eaten);
      delete known[eaten]; delete owner[eaten];
      if (dead) dead[eaten] = 1;
    }
    while (r.left() >= 4) {
      var start = r.p, id = r.u32();
      if (!id) break;
      r.p += 10;
      var fl = r.u8();
      if (fl & 0x80) r.p++;
      if (fl & 0x02) r.p += 3;
      if (fl & 0x04) r.strBytes();
      if (fl & 0x08) r.strBytes();
      var mine = ownerOf(id) === idx;
      if (known[id]) { if (mine) w.bytes(u8.subarray(start, r.p)); continue; }
      if (dead && dead[id]) continue; // gone: not back
      var a = worlds[idx].cells[id] || {}, b = (other && other.cells[id]) || {};
      var rgb = a.rgb || b.rgb, skin = a.skin || b.skin, name = a.name || b.name;
      var nf = (fl & 0x31) | 0x02 | (skin && skin.length ? 0x04 : 0) | (name && name.length ? 0x08 : 0);
      w.bytes(u8.subarray(start, start + 14)).u8(nf).bytes(rgb || [128, 128, 128]);
      if (nf & 0x04) w.bytes(skin).u8(0);
      if (nf & 0x08) w.bytes(name).u8(0);
      known[id] = 1;
    }
    w.u32(0);
    var keep = [];
    if (r.left() >= 2) {
      var n = r.u16();
      for (i = 0; i < n && r.left() >= 4; i++) {
        var rid = r.u32();
        if (other && other.cells[rid]) { if (owner[rid] === idx) owner[rid] = 1 - idx; continue; } // still seen
        keep.push(rid); delete known[rid]; delete owner[rid];
        if (dead && ownEver[rid]) dead[rid] = 1;
      }
    }
    w.u8(keep.length & 255).u8(keep.length >> 8);
    keep.forEach(function (k) { w.u32(k); });
    return w.out();
  }

  // How far a cell seen at (x, y) is from cell o of the other connection's World, taken at the same
  // server tick. Both connections get the same ticks a few ms apart, so the other one may be one or
  // two updates ahead (compare with where o was) or one behind (compare with where o is heading).
  // The same cell at the same tick is ~3 units off; a different one, even the other half of a
  // split, is a diameter away. A fast cell compared at different ticks is 100-200 off.
  function tickDistance(o, x, y) {
    var d = Math.abs(o.x - x) + Math.abs(o.y - y);
    if (o.px !== undefined) {
      d = Math.min(d, Math.abs(o.px - x) + Math.abs(o.py - y),
        Math.abs(2 * o.x - o.px - x) + Math.abs(2 * o.y - o.py - y));
      if (o.ppx !== undefined) d = Math.min(d, Math.abs(o.ppx - x) + Math.abs(o.ppy - y));
    }
    return d;
  }
  function sameKind(a, b) {
    return (a.flags & 0x31) === (b.flags & 0x31) && Math.abs(a.size - b.size) <= 1 + a.size * 0.03;
  }

  // Multibox ids: each connection also numbers the cells its own way (the same virus is
  // 2131856813 on one and 1957264192 on the other). A cell one connection sees for the first time
  // takes the id the other connection already shows it under (same place, same size), so the core
  // gets one cell, not two on top of each other. me: { alias: local id -> core id, claimed: core
  // id -> local id }; other: the other connection's World (core ids). Rewrites 16 and 32 in place.
  // A cell that still misses (usually a split, before the other connection has it) is merged later
  // by dedupeBoxes.
  function aliasIds(u8, me, other) {
    var op = u8[0], dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
    var alias = me.alias, claimed = me.claimed;
    function forget(local) { var c = alias[local]; if (c !== undefined) { delete alias[local]; if (claimed[c] === local) delete claimed[c]; } }
    function core(local, x, y, size, flags) {
      var c = alias[local];
      if (c !== undefined) return c;
      c = local;
      if (other && x !== undefined) {
        // strict (same tick): a looser limit matched small split pieces with the other half; one id
        // then stood for two cells and a ghost stayed behind. What misses here dedupeBoxes merges.
        var best = -1, bestD = 6 + size * 0.02, cells = other.cells, me0 = { flags: flags, size: size };
        for (var id in cells) {
          var o = cells[id];
          if (claimed[id] !== undefined || !sameKind(me0, o)) continue;
          var d = tickDistance(o, x, y);
          if (d <= bestD) { bestD = d; best = +id; }
        }
        if (best >= 0) c = best;
      }
      if (claimed[c] !== undefined) c = local; // already one of ours under that id
      alias[local] = c; claimed[c] = local;
      return c;
    }
    function put(pos, v) { dv.setUint32(pos, v >>> 0, true); }
    if (op === 32) { if (u8.length >= 5) put(1, core(dv.getUint32(1, true))); return u8; }
    if (op === 18) { me.alias = {}; me.claimed = {}; return u8; }
    if (op !== 16) return u8;
    var r = new Reader(u8, 1), i, eaten = [];
    var eat = r.u16();
    for (i = 0; i < eat; i++) {
      put(r.p, core(dv.getUint32(r.p, true))); r.p += 4;
      var e = dv.getUint32(r.p, true); put(r.p, core(e)); eaten.push(e); r.p += 4;
    }
    while (r.left() >= 4) {
      var at = r.p, id = r.u32(); if (!id) break;
      put(at, core(id, dv.getInt32(r.p, true), dv.getInt32(r.p + 4, true), dv.getUint16(r.p + 8, true), u8[r.p + 10]));
      r.p += 10;
      var fl = r.u8();
      if (fl & 0x80) r.p++;
      if (fl & 0x02) r.p += 3;
      if (fl & 0x04) r.strBytes();
      if (fl & 0x08) r.strBytes();
    }
    if (r.left() >= 2) {
      var n = r.u16();
      for (i = 0; i < n && r.left() >= 4; i++) { var rid = dv.getUint32(r.p, true); put(r.p, core(rid)); eaten.push(rid); r.p += 4; }
    }
    eaten.forEach(forget);
    return u8;
  }

  // Multibox: cells both connections show under different ids. A fast cell (a split) can miss its
  // match on first sight; the core then had two cells on top of each other and the 2016 jelly
  // physics squashed them ("bitten" cells after a split). Pairs are looked for among the cells only
  // one world has under that id, compared at the same tick (tight: ~3 units apart is the same cell),
  // and only when each is the other's closest. Of a pair, the id kept is:
  // - an own cell's: the core's camera and alive state follow the ids it got in op 32, so those are
  //   never removed (v0.9.3 removed them: camera broken, cells gone);
  // - else one the core already shows (so nothing on screen disappears);
  // - else the first connection's.
  // The connection whose id goes has its local id pointed at the kept one and its world entry
  // moved; its next updates then come under the kept id (and mergeForCore leaves them to the
  // cell's owner). A pair whose kept id the core doesn't show yet waits for the next update.
  // boxes: [{ ids, world, own() }, ...]; known: core id -> 1. Returns the ids to remove from the core.
  function dedupeBoxes(boxes, known) {
    var a = boxes[0], b = boxes[1];
    if (!a || !b) return [];
    var wa = a.world.cells, wb = b.world.cells, sa = [], sb = [], id;
    for (id in wa) if (!wb[id]) sa.push(+id);
    for (id in wb) if (!wa[id]) sb.push(+id);
    if (!sa.length || !sb.length) return [];
    function dist(p, q) { return Math.min(tickDistance(p, q.x, q.y), tickDistance(q, p.x, p.y)); }
    function closest(list, cells, c) {
      var best = -1, bestD = Infinity;
      for (var i = 0; i < list.length; i++) {
        var o = cells[list[i]];
        if (!o || !sameKind(c, o)) continue;
        var d = dist(c, o);
        if (d < bestD) { bestD = d; best = list[i]; }
      }
      return { id: best, d: bestD };
    }
    function rename(box, from, to) {
      var ids = box.ids, local = ids.claimed[from];
      if (local === undefined) local = from;
      ids.alias[local] = to; delete ids.claimed[from]; ids.claimed[to] = local;
      var c = box.world.cells[from];
      delete box.world.cells[from];
      if (c) box.world.cells[to] = c;
    }
    var ownA = a.own(), ownB = b.own(), drops = [];
    for (var i = 0; i < sa.length; i++) {
      var ia = sa[i], ca = wa[ia];
      var m = closest(sb, wb, ca);
      if (m.id < 0 || m.d > 6 + ca.size * 0.02) continue;
      if (closest(sa, wa, wb[m.id]).id !== ia) continue; // not each other's closest
      var ib = m.id, aOwn = ownA.indexOf(ia) >= 0, bOwn = ownB.indexOf(ib) >= 0;
      if (aOwn && bOwn) continue;
      var keepA = aOwn || (!bOwn && (!!known[ia] || !known[ib]));
      var keep = keepA ? ia : ib, drop = keepA ? ib : ia;
      if (!known[keep] && known[drop]) continue; // the kept one isn't on screen yet
      if (keepA) rename(b, ib, ia); else rename(a, ia, ib);
      sb.splice(sb.indexOf(ib), 1);
      drops.push(drop);
    }
    return drops;
  }

  // Multibox safety net for the camera: the core centres on the cells it got in op 32 until it's
  // told they're gone. An id it has as ours that is no longer ours on either connection, or that no
  // connection shows any more, gets no updates: it stays frozen where it was and drags the camera
  // (a small leftover of a split). After a second like that it's removed from the core.
  // Also frozen: one of our pieces (not a connection's biggest cell) that hasn't been in an update
  // for 50 ticks (2 s) while that connection's other cells were in the last 5: the server no longer
  // has it, even if a removal got lost somewhere. Removed right away.
  // coreOwn: id -> 1 (what the core has as ours); since: id -> when it was first seen orphaned;
  // why (optional): id -> reason, for the log. Returns the ids to remove (and forgets them in coreOwn).
  function findGhosts(coreOwn, since, boxes, now, why) {
    var own = {}, seen = {}, frozen = {}, out = [], id;
    why = why || {};
    boxes.forEach(function (b) {
      if (!b) return;
      var mine = b.own(), cells = b.world.cells, newest = -1, biggest = null;
      mine.forEach(function (o) {
        own[o] = 1;
        var c = cells[o];
        if (!c) return;
        if (c.t > newest) newest = c.t;
        if (!biggest || c.size > biggest.size) biggest = c;
      });
      for (var c in cells) seen[c] = 1;
      if (newest >= 0 && b.world.tick - newest <= 5) mine.forEach(function (o) {
        var c = cells[o];
        if (c && c !== biggest && c.t !== undefined && newest - c.t >= 50) frozen[o] = 1;
      });
    });
    for (id in coreOwn) {
      if (frozen[id]) { why[id] = "frozen"; out.push(+id); delete since[id]; delete coreOwn[id]; continue; }
      if (own[id] && seen[id]) { delete since[id]; continue; }
      if (since[id] === undefined) { since[id] = now; continue; }
      if (now - since[id] >= 1000) { why[id] = own[id] ? "not shown" : "not ours"; out.push(+id); delete since[id]; delete coreOwn[id]; }
    }
    for (id in since) if (!coreOwn[id]) delete since[id];
    return out;
  }
  // ids a cell update takes away (eaten, then the removal list)
  function cellsGone(u8) {
    var r = new Reader(u8, 1), out = [], i;
    var eat = r.u16();
    for (i = 0; i < eat; i++) { r.p += 4; out.push(r.u32()); }
    while (r.left() >= 4) {
      if (!r.u32()) break;
      r.p += 10;
      var fl = r.u8();
      if (fl & 0x80) r.p++;
      if (fl & 0x02) r.p += 3;
      if (fl & 0x04) r.strBytes();
      if (fl & 0x08) r.strBytes();
    }
    if (r.left() >= 2) { var n = r.u16(); for (i = 0; i < n && r.left() >= 4; i++) out.push(r.u32()); }
    return out;
  }
  // a cell update for the core: { cells: [{id, x, y}], gone: [ids eaten or removed] }
  function cellUpdates(u8) {
    var r = new Reader(u8, 1), cells = [], gone = [], i;
    var eat = r.u16();
    for (i = 0; i < eat; i++) { r.p += 4; gone.push(r.u32()); }
    while (r.left() >= 4) {
      var id = r.u32(); if (!id) break;
      var x = r.i32(), y = r.i32(); r.p += 2;
      var fl = r.u8(), rgb = null;
      if (fl & 0x80) r.p++;
      if (fl & 0x02) { rgb = u8.slice(r.p, r.p + 3); r.p += 3; }
      if (fl & 0x04) r.strBytes();
      if (fl & 0x08) r.strBytes();
      cells.push({ id: id, x: x, y: y, rgb: rgb });
    }
    if (r.left() >= 2) { var n = r.u16(); for (i = 0; i < n && r.left() >= 4; i++) gone.push(r.u32()); }
    return { cells: cells, gone: gone };
  }
  // Stuck pieces: what the core holds as ours (track: id -> {x, y, changed}, the last place sent and
  // when it last moved), grouped by connection (groups: [[ids]]). A piece that hasn't moved for 1 s
  // while another of the same connection moved in the last 200 ms is stuck: the server no longer
  // has it, whatever got lost on the way (a cell that stops with the rest of its connection, at the
  // mouse, is left alone). Returns the ids.
  function stuckOwn(track, groups, now) {
    var out = [];
    groups.forEach(function (ids) {
      var moving = false, i;
      for (i = 0; i < ids.length; i++) { var t = track[ids[i]]; if (t && now - t.changed < 200) { moving = true; break; } }
      if (!moving) return;
      for (i = 0; i < ids.length; i++) { var s = track[ids[i]]; if (s && !s.muted && now - s.changed >= 1000) out.push(ids[i]); }
    });
    return out;
  }

  var api = {
    CFG: CFG, murmur2: murmur2, rotateKey: rotateKey, xorInPlace: xorInPlace, lz4Block: lz4Block,
    Translator: Translator, findServerBody: findServerBody, bouncerBody: bouncerBody, splitRegionMode: splitRegionMode,
    pbEncode: pbEncode, pbDecode: pbDecode, Account: Account, SkinBook: SkinBook, World: World, mergeForCore: mergeForCore, shiftCells: shiftCells,
    xfPt: xfPt, xfInv: xfInv, xfRect: xfRect, xfCells: xfCells, xfPacket: xfPacket, fitFrames: fitFrames, aliasIds: aliasIds,
    dedupeBoxes: dedupeBoxes, tickDistance: tickDistance, findGhosts: findGhosts, cellsGone: cellsGone,
    cellUpdates: cellUpdates, stuckOwn: stuckOwn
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

  // today's config id; also handed to the 2016 shop UI (it loads today's GameConfiguration.json)
  var latestIdP = null;
  function latestConfigId() {
    if (!latestIdP) latestIdP = fetch(CFG.master + "/getLatestID").then(function (r) { return r.text(); }).then(function (cid) {
      cid = String(cid).trim();
      if (!/^\d+$/.test(cid)) throw new Error("getLatestID: " + cid.slice(0, 40));
      return cid;
    });
    return latestIdP;
  }
  // The 2016 Miniclip UI reads its config from config_url/<id>/... (today's layout is the same, v15).
  if (window.EnvConfig) {
    window.EnvConfig.load_local_configuration = "false";
    window.EnvConfig.config_url = CONFIG_BASE.replace(/\/$/, "");
  }

  // The 2016 UI loads GameConfiguration.json and <lang>_text.json itself (XHR). Today's files need
  // small changes for it, so it gets adapted copies (blob: URLs) in their place:
  // - config: "Default Settings - Localization" (defaultLanguage) no longer exists;
  // - texts: en_text.json is now a list of {k, v}; en_client_text.json still has the 2016 map
  //   format and the 2016 keys, minus three that are filled in here.
  var files2016 = {};
  var TEXTS_2016_MISSING = {
    menu_skin_activation_subtitle: "Skin activated",
    menu_skin_activation_info: "You can change your skin at any time in the Skins menu.",
    menu_main_gifts: "Gifts",
    skins_events_tag: "Events" // the tab that groups today's seasonal tabs
  };
  function blobUrl(obj) { return URL.createObjectURL(new Blob([JSON.stringify(obj)], { type: "application/json" })); }
  function adaptConfigFor2016(json) {
    var gc = json.gameConfig || {};
    if (!gc["Default Settings - Localization"]) gc["Default Settings - Localization"] = [{ key: "defaultLanguage", value: "en" }];
    // 2016 skins carry their shop tab ("PREMIUM", "VETERAN"…); today it comes from skinType through
    // "Visual - Tabs Associations". The 2016 UI matches tabs by substring, except VETERAN (exact).
    // Prices: 2016 items have type (SOFT = coins, INAPP = money, REWARD = level-up) and originId (the
    // purchase id); today's skins point at the sheet and row instead (referenceSheet/referenceValue).
    // Skins with no coin price (offer bundles, event rewards) and animated ones (no still image) go to
    // a tab that isn't shown, so they only appear under Owned.
    var assoc = {}, soft = {}, spine = {};
    (gc["Visual - Tabs Associations"] || []).forEach(function (a) { (assoc[a.skinType] = assoc[a.skinType] || []).push(a.tabDescription); });
    (gc["Wallet - Soft Purchases"] || []).forEach(function (p) { soft[p.id] = p; });
    (gc["Gameplay - Equippable Skins"] || []).forEach(function (e) { if (!e.image || e.image === "uses_spine") spine[e.productId] = 1; });
    (gc["Shop - Skins"] || []).forEach(function (s) {
      var sheet = s.referenceSheet;
      if (s.type == null) s.type = sheet === "Wallet - Soft Purchases" ? "SOFT" : sheet === "Gameplay - XP to Level" ? "REWARD" : "WALLET";
      if (s.originId == null) s.originId = s.referenceValue;
      if (s.tab != null) return;
      var buyable = !spine[s.productIdToQuantify] && (s.type === "SOFT" ? !!soft[s.originId] : s.type === "REWARD");
      // "promotional" skins only show while a promotion turns them on, and promotions are off here
      // (their popups sell coins for money): the ones with a coin price are shown all the time
      if (buyable && s.visibility === "promotional") s.visibility = "default";
      // today's ~100 seasonal tabs don't fit the 2016 tab bar: they're grouped like in 2016
      var t = assoc[s.skinType] || [];
      s.tab = !buyable ? "HIDDEN" : t.indexOf("VETERAN") >= 0 ? "VETERAN" : t.indexOf("PREMIUM") >= 0 ? "PREMIUM"
        : t.indexOf("FREE") >= 0 ? "FREE" : "EVENTS";
    });
    var keepTabs = { PREMIUM: 1, VETERAN: 1, FREE: 1, OWNED: 1 };
    gc["Visual - Shop Skins Tabs"] = (gc["Visual - Shop Skins Tabs"] || []).filter(function (x) { return keepTabs[x.tabDescription]; })
      .concat([{ tabDescription: "EVENTS", tabName: "skins_events_tag", tabOrder: 1015 }]);
    (gc["Shop - Boost Items"] || []).forEach(function (b) { if (b.type == null) b.type = soft[b.purchaseId] ? "SOFT" : "INAPP"; });
    // Coins for real money went through the 2016 Xsolla flow, which can't be checked against today's
    // payment backend: the coins screen stays empty rather than risk a charge that delivers nothing.
    gc["Shop - Coins"] = [];
    files2016.config = blobUrl(json);
  }
  var textsP = null;
  function clientTexts(cid) {
    if (!textsP) textsP = fetch(CONFIG_BASE + cid + "/en_client_text.json").then(function (r) { return r.json(); }).then(function (j) {
      var t = j && j.texts;
      if (t && typeof t === "object" && !Array.isArray(t)) {
        for (var k in TEXTS_2016_MISSING) if (t[k] == null) t[k] = TEXTS_2016_MISSING[k];
        // the 2016 UI only fills in %@
        if (typeof t.menu_hourly_not_ready === "string") t.menu_hourly_not_ready = t.menu_hourly_not_ready.replace("%i", "more");
        files2016.texts = blobUrl(j);
      }
      return j;
    });
    return textsP;
  }
  var configP = null;
  function configJson() {
    if (!configP) configP = latestConfigId().then(function (cid) {
      return fetch(CONFIG_BASE + cid + "/GameConfiguration.json").then(function (r) { return r.json(); }).then(function (j) {
        try { adaptConfigFor2016(j); } catch (e) { console.warn("[late2016] 2016 config adapt", e); }
        return j;
      });
    });
    return configP;
  }
  // asset manifest: image -> folder (config id) it lives in
  var manifestP = null;
  function manifestJson(cid) {
    if (!manifestP) manifestP = fetch(CONFIG_BASE + cid + "/checksums/_manifestBase.json").then(function (r) { return r.json(); })
      .catch(function () { return { assets: [] }; }).then(function (j) {
        var m = {};
        (j.assets || []).forEach(function (a) { m[a.id] = a.base; });
        skins.manifest = m;
        return j;
      });
    return manifestP;
  }
  // what the 2016 UI's getLatestID waits for: the id, once the adapted files are ready
  function configFor2016() {
    return latestConfigId().then(function (cid) {
      return Promise.all([configJson(), clientTexts(cid), manifestJson(cid)]).catch(function (e) { console.warn("[late2016] 2016 files", e); })
        .then(function () { return cid; });
    });
  }
  // Today's promotions (popups with real-money "Buy Now" offers) would go through the 2016 payment
  // flow too: the 2016 promotion system gets an empty list.
  var NO_PROMOS = URL.createObjectURL(new Blob(['<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><array/></plist>'], { type: "text/xml" }));
  (function () {
    var open = XMLHttpRequest.prototype.open;
    XMLHttpRequest.prototype.open = function (method, url) {
      if (typeof url === "string" && url.indexOf(CONFIG_BASE) === 0) {
        if (files2016.config && /\/GameConfiguration\.json$/.test(url)) arguments[1] = files2016.config;
        else if (files2016.texts && /\/en_text\.json$/.test(url)) arguments[1] = files2016.texts;
        else if (/\/PromotionSystemConfiguration\.plist$/.test(url)) arguments[1] = NO_PROMOS;
      }
      return open.apply(this, arguments);
    };
  })();

  function loadSkinConfig() {
    latestConfigId().then(function (cid) {
      return Promise.all([
        configJson(),
        manifestJson(cid),
        cid
      ]);
    }).then(function (v) {
      var manifest = {};
      (v[1].assets || []).forEach(function (a) { manifest[a.id] = a.base; });
      skins.manifest = manifest;
      var gc = v[0].gameConfig || {};
      skins.book.load(gc, CONFIG_BASE, manifest, v[2]);
      acct.xpTable = gc["Gameplay - XP to Level"] || null;
      menu.loadNames(v[2]);
      if (acct.user) { showProfile(acct.user); menu.update(); }
      skins.ready = true;
      log("skin config", v[2], Object.keys(skins.book.byName).length, "skins,", Object.keys(skins.book.free).length, "free");
      var p = skins.pending; skins.pending = [];
      p.forEach(function (n) { ensureSkin(n[0], n[1]); });
    }).catch(function (e) { console.warn("[late2016] skin config failed:", e); });
  }

  // stage 1 of an animated skin: the first 512x512 frame of its spine .png, as a blob URL (the
  // image loader gives the Miniclip CDN its CORS request: see the Image src hook)
  var stills = {};
  function spineStill(e) {
    if (e.still) return Promise.resolve(e.still);
    if (!stills[e.spinePng]) stills[e.spinePng] = new Promise(function (res, rej) {
      var img = new Image();
      img.crossOrigin = "anonymous";
      img.onload = function () {
        try {
          var c = document.createElement("canvas"), n = Math.min(512, img.naturalHeight || 512);
          c.width = c.height = n;
          c.getContext("2d").drawImage(img, 0, 0, n, n, 0, 0, n, n);
          c.toBlob(function (b) { b ? res(URL.createObjectURL(b)) : rej(new Error("toBlob")); }, "image/png");
        } catch (err) { rej(err); }
      };
      img.onerror = function () { rej(new Error("load " + e.spinePng)); };
      img.src = e.spinePng;
    });
    return stills[e.spinePng].then(function (u) { e.still = u; return u; });
  }

  api.spineStill = spineStill;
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
      var id = "skin_" + s.slice(1), known = skins.book.byProduct[id];
      // Animated (spine) skins: the 2016 core can't animate them, so they get their first stage, a
      // still frame cut from the spine .png. Without one, the plain cell in the server's colour.
      if (known && known.spine) {
        if (!known.spinePng) { skins.registered[key] = 3; return; }
        skins.registered[key] = 1;
        spineStill(known).then(function (u) {
          skins.registered[key] = coreRegister(null, s, u, 2, known.color) ? 2 : 3;
        }).catch(function (e) { log("animated skin", s, e); skins.registered[key] = 3; });
        return;
      }
      if (s.charAt(0) === "%" && !known) { // custom skin: only when its .meta exists
        skins.registered[key] = 1;
        fetch(CUSTOM_SKINS + id + ".meta").then(function (r) { return r.ok ? r.text() : ""; }).then(function (meta) {
          var m = /<key>color<\/key>\s*<(?:integer|string)>([^<]+)</.exec(meta);
          if (!m) { skins.registered[key] = 3; return; } // not a custom skin either: plain cell
          var color = parseInt(m[1], m[1].indexOf("0x") === 0 ? 16 : 10) || 0;
          if (coreRegister(null, s, CUSTOM_SKINS + id + ".png", 2, color)) skins.registered[key] = 2;
        }).catch(function () { skins.registered[key] = 3; });
        return;
      }
      skins.registered[key] = 3;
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

  // The menu account (profile, coins, shop, free coins, boosts) is always cell 1's.
  function sendAccount(payload) {
    var s = state.socket;
    if (!s || s.readyState !== 1) return false;
    var box = s.boxes[0];
    if (!box || !box.t.ready || box.ws.readyState !== 1) return false;
    box.ws.send(box.t.sendApp(payload));
    return true;
  }

  // Disconnect reason 3: the same account logged in on another socket (e.g. a second tab).
  // Both tabs would keep reconnecting and kicking each other, so this one stays a guest
  // until the user logs in here again.
  // Disconnect reasons that mean "this login isn't accepted" (today's client: 9 unreachable realm,
  // 11 not authorized by realm, 12 bad request). The server closes the connection right after; the
  // next one plays as a guest instead of sending the same login again (a reconnect loop).
  var LOGIN_REFUSED = { 9: "unreachable realm", 11: "not authorized by realm", 12: "bad request" };
  function onLoginRefused(reason) {
    var p = acct.provider;
    acct.refused = LOGIN_REFUSED[reason];
    var $ = window.jQuery;
    if ($) {
      $("#helloContainer").attr("data-logged-in", "0").attr("data-has-account-data", "0");
      $(".agario-profile-name").text("Login refused (" + p + ")");
      $(".agario-profile-picture").attr("src", "mc/img/profilepic_guest.png");
    }
    menu.update();
    setTimeout(function () {
      alert("agar.io's server refused the " + p + " login (" + acct.refused + "). You're playing as a guest; try the other login.");
    }, 0);
  }

  function onLoggedInElsewhere() {
    acct.kicked = true;
    var $ = window.jQuery; if (!$) return;
    $("#helloContainer").attr("data-logged-in", "0").attr("data-has-account-data", "0");
    $(".agario-profile-name").text("Logged in on another tab");
    $(".agario-profile-picture").attr("src", "mc/img/profilepic_guest.png");
    menu.update();
  }

  function sendLogin() {
    if (!acct.token || !acct.provider || acct.kicked || acct.refused) return;
    if (sendAccount(Account.loginRequest(acct.provider, acct.token))) log("login sent (" + acct.provider + ")");
  }

  function onAccountMessage(payload) {
    Account.openEnvelope(payload, inflate).then(function (req) {
      if (!req || !req[1]) return;
      var type = req[1][0];
      var u = acct.user;
      try { ui2016.fromServer(type, req); } catch (e) { console.warn("[late2016] 2016 UI bridge", type, e); }
      if (type === 11) {
        u = Account.parseLoginResponse(req);
        if (u) {
          u.boostsAt = Date.now();
          u.timedAt = Date.now();
          acct.user = u; showProfile(u); menu.update();
          if (u.skin) ensureSkin("skin", u.skin.indexOf("skin_") === 0 ? "%" + u.skin.slice(5) : u.skin);
          log("logged in as", u.name, "level", u.level);
        }
      } else if (type === 75 && u && req[75]) { // wallet updates (coins after free coins, boosts used, …)
        Account.walletUpdates(req[75][0]).forEach(function (w) { u.wallet[w.productId] = w.amount; });
        menu.update();
      } else if (type === 81 && u && req[81]) { // settings saved: Update_user_settings_response{1 repeated User_setting}
        (pbDecode(req[81][0])[1] || []).forEach(function (b) {
          var s = pbDecode(b); if (s[2] && s[2][0] === 1) u.skin = pbStr(s[3] && s[3][0]);
        });
        menu.update();
      } else if (type === 111 && u && req[111]) { // free coins claimed: next one in N seconds
        var te = pbDecode(req[111][0]);
        if (te[1]) { var ev = Account.timedEvent(te[1][0]); u.timed[ev.eventId] = ev.seconds; u.timedAt = Date.now(); }
        menu.update();
      } else if (type === 113 && u && req[113]) { // boost activated
        var br = pbDecode(req[113][0]);
        if (br[1]) {
          var bi = Account.boostItem(br[1][0]);
          menu.syncBoosts();
          u.boosts = u.boosts.filter(function (x) { return x.productId !== bi.productId; });
          if (bi.seconds > 0) u.boosts.push(bi);
        }
        menu.update();
      } else if (type === 62 && u && req[62]) { // game over: refreshed stats
        var go = pbDecode(req[62][0]);
        if (go[5]) u.stats = Account.userStats(go[5][0]);
      } else if (type === 30) {
        var ping = pbDecode(req[30][0]);
        sendAccount(Account.pong(ping[1] ? ping[1][0] : 0));
      } else if (type === 20) {
        var d = req[20] ? pbDecode(req[20][0]) : {};
        var reason = d[1] ? d[1][0] : 0;
        console.warn("[late2016] account server disconnect, reason", reason);
        if (reason === 3) onLoggedInElsewhere();
        else if (LOGIN_REFUSED[reason]) onLoginRefused(reason);
      } else log("account message type", type);
    }).catch(function (e) { console.warn("[late2016] account message", e); });
  }

  function ui2016Active() {
    try { return !!(acct.user && !acct.kicked && window.MC && window.MC.isUserLoggedIn && window.MC.isUserLoggedIn()); } catch (e) { return false; }
  }

  // ------------------------------------------------------ 2016 shop bridge
  // The 2016 Miniclip UI (mc/agario.js: shop, skins, boosts, free coins) speaks the 2016
  // account protocol: it gets envelopes through MC.onMobileData() and sends them through
  // core.proxyMobileData(). Most of today's schema is the same; what changed is translated:
  // - User_wallet_item: 2016 {1 productId, 2 quantity}, today {1 type, 2 productId, 3 amount}
  // - Product_update:   2016 {1 origin, 2 productId, 3 finalAmount, 4 deltaAmount, 5 type},
  //                     today {1 origin, 2 User_wallet_item, ...}
  // - User_info field 8 (2016 questsCompleted, today a message), Login_response realm (Google 3 vs 4)
  // - wallet updates arrive as type 75 today, 77 in 2016
  // Login and pings stay with the shim (today's Login_request is different and already handled).
  //
  // Multibox: the same UI serves the second cell's account. While its shop is open for that account
  // (see useAccount), the UI is given that account's login and what happened to it since, and what
  // the UI sends goes to the second connection; when the shop closes, the first account is given
  // back the same way. Messages for the account the UI isn't showing are kept for then.
  var ui2016 = api.ui2016 = (function () {
    var lastLogin = null, deliverTimer = null, timedTimer = null;
    var target = 1, logins = { 1: null, 2: null }, providers = { 1: null, 2: null }, history = { 1: [], 2: [] };
    var link2 = { send: null, user: null }; // set by the multibox module
    var REPLAY = { 75: 1, 81: 1, 111: 1, 113: 1 }; // what changes an account after its login
    function userOf(acc) { return acc === 2 ? (link2.user && link2.user()) : acct.user; }

    // Free coins: the 2016 dialog shows "Processing transaction..." until a 111 comes back. If the
    // server doesn't answer (it happens on today's site too), the dialog gets one after 6 s with the
    // timer the shim knows (at least a minute), so it can be closed and tried again.
    function hourlyLeft() {
      var u = userOf(target);
      if (!u || !u.timed || u.timed.hourlyBonus == null) return 0;
      return Math.max(0, Math.round(u.timed.hourlyBonus - (Date.now() - (u.timedAt || Date.now())) / 1000));
    }
    function hourlyEvent(seconds, fallback) {
      if (seconds == null) seconds = hourlyLeft() || fallback || 3600;
      return [[1, "s", "hourlyBonus"], [2, "v", seconds]];
    }
    function awaitTimed() {
      clearTimeout(timedTimer);
      timedTimer = setTimeout(function () {
        log("free coins: no reply, unblocking the 2016 dialog");
        deliver(111, [[1, "m", hourlyEvent(null, 60)]]);
      }, 6000);
    }

    function deliverRaw(type, payload) {
      if (!window.MC || typeof window.MC.onMobileData !== "function") return false;
      var env = pbEncode([[1, "v", 1], [2, "m", [[1, "v", type], [type, "b", payload]]]]);
      log("-> 2016 UI", type, env.length + "b");
      window.MC.onMobileData(env);
      return true;
    }
    function deliver(type, payloadFields) { return deliverRaw(type, pbEncode(payloadFields)); }

    function walletItem(b) { // today's User_wallet_item -> 2016
      var w = Account.walletItem(b);
      return [[1, "s", w.productId], [2, "v", w.amount]];
    }
    // today's Product_update -> 2016 User_data_update{1 type 20, 20 Product_update} (2016 lists of
    // "productUpdates" hold User_data_update: 20 = product, 10 = XP/level)
    function productUpdate(b) {
      var p = pbDecode(b), item = p[2] && p[2][0] instanceof Uint8Array ? Account.walletItem(p[2][0]) : { productId: "", amount: 0 };
      var u = userOf(target), before = u && u.wallet && u.wallet[item.productId] || 0;
      if (DEBUG) log("product update", JSON.stringify(Object.keys(p)), item.productId, item.amount);
      return [[1, "v", 20], [20, "m", [[1, "v", p[1] ? p[1][0] : 0], [2, "s", item.productId], [3, "v", item.amount],
        [4, "v", item.amount - before], [5, "v", 0]]]];
    }
    function list(arr, fn, num) { return (arr || []).map(function (b) { return [num, "m", fn(b)]; }); }
    function passList(arr, num) { return (arr || []).map(function (b) { return [num, "b", b]; }); }

    function loginResponse(lr, cid) {
      var ui = lr[7] ? pbDecode(lr[7][0]) : {};
      var v = function (o, n, d) { return o[n] ? o[n][0] : d; };
      var userInfo = [[1, "s", pbStr(v(ui, 1))], [2, "s", pbStr(v(ui, 2))], [3, "v", v(ui, 3, 0)], [4, "v", v(ui, 4, 1)],
        [5, "v", 0], [6, "v", 1], [7, "v", 0], [8, "v", 0]];
      return [[1, "v", (target === 2 ? providers[2] : acct.provider) === "google" ? 3 : 2], [3, "v", 0], [5, "v", Number(cid) || 0],
        [6, "m", [[1, "s", ""], [2, "v", 0], [3, "v", 0]]],
        [7, "m", userInfo],
        [8, "b", lr[8] ? lr[8][0] : new Uint8Array(0)]]
        .concat(list(lr[9], walletItem, 9), passList(lr[10], 10), passList(lr[11], 11), passList(lr[12], 12))
        .concat([[13, "m", []], [14, "s", ""], [15, "m", []]]);
    }

    // the UI needs its own config loaded before it can take the user: retry until it says logged in
    // from: the account the UI showed before (switching accounts)
    function deliverLogin(then, from) {
      clearTimeout(deliverTimer);
      if (!lastLogin) return;
      var tries = 0;
      (function attempt() {
        latestConfigId().then(function (cid) {
          if (!lastLogin) return;
          var ok = false;
          // another account was shown: a login adds its items to the ones the UI has (the other
          // account's skins showed under Owned), so they all go back to "not owned" first
          // (agario.js: MC.lateResetOwned -> resetModels)
          if (from) try { if (window.MC && window.MC.lateResetOwned) window.MC.lateResetOwned(); } catch (e) {}
          try { ok = deliver(11, loginResponse(lastLogin, cid)) && window.MC.isUserLoggedIn && window.MC.isUserLoggedIn(); } catch (e) { log("2016 login", e); }
          if (ok) {
            log("2016 UI logged in" + (target === 2 ? " (cell 2's account)" : ""));
            // what changed since the login (coins, skin, boosts, timers)
            history[target].forEach(function (h) { try { apply(h[0], h[1]); } catch (e) {} });
            if (then) then();
            return;
          }
          if (++tries < 30) deliverTimer = setTimeout(attempt, 1000);
        });
      })();
    }

    // acc: 1 (the first cell's account, the default) or 2
    function fromServer(type, req, acc) {
      acc = acc || 1;
      if (type === 11) {
        var b = req[11] && req[11][0];
        logins[acc] = b ? pbDecode(b) : null;
        history[acc] = [];
        if (acc === target) { lastLogin = logins[acc]; deliverLogin(); }
        return;
      }
      if (REPLAY[type]) { history[acc].push([type, req]); if (history[acc].length > 300) history[acc].shift(); }
      if (acc === target) apply(type, req);
    }
    // the UI shows the given account's data and talks to its connection (then: once it has it)
    function useAccount(acc, provider, then) {
      if (acc === 2) providers[2] = provider;
      if (acc === target) { if (then) then(); return; }
      if (!logins[acc]) return;
      var from = target;
      target = acc;
      lastLogin = logins[acc];
      log("2016 UI: now cell " + acc + "'s account");
      deliverLogin(then, from);
    }

    function apply(type, req) {
      var b = req[type] && req[type][0];
      switch (type) {
        case 75: // Wallet_updates{2 repeated Product_update}
          if (b) deliver(77, [[1, "s", "web"]].concat(list(pbDecode(b)[2], productUpdate, 2)));
          return;
        case 71: { // Soft_purchase_response{1 result, 2 purchaseId, 3 repeated Product_update}
          if (!b) return;
          var sp = pbDecode(b);
          if (DEBUG) log("soft purchase response", JSON.stringify(Object.keys(sp)), sp[1] && sp[1][0]);
          deliver(71, [[1, "v", sp[1] ? sp[1][0] : 0], [2, "b", sp[2] ? sp[2][0] : new Uint8Array(0)]].concat(list(sp[3], productUpdate, 3)));
          return;
        }
        case 111: { // free coins: {1 User_timed_event, 2 repeated Product_update}
          clearTimeout(timedTimer);
          var te = b ? pbDecode(b) : {};
          if (DEBUG) log("timed event response", JSON.stringify(Object.keys(te)));
          // the 2016 UI replaces all its timers with this one and needs it to be hourlyBonus
          var ev = te[1] && Account.timedEvent(te[1][0]);
          deliver(111, [[1, "m", hourlyEvent(ev && ev.eventId === "hourlyBonus" ? ev.seconds : null)]].concat(list(te[2], productUpdate, 2)));
          return;
        }
        case 113: { // boost: {1 User_boost_item, 2 repeated Product_update}
          if (!b) return;
          var r = pbDecode(b);
          deliver(type, (r[1] ? [[1, "b", r[1][0]]] : []).concat(list(r[2], productUpdate, 2)));
          return;
        }
        case 62: { // game over: today's stats are field 5, 2016 wants them in 4
          if (!b) return;
          var go = pbDecode(b);
          deliver(62, [[1, "v", 0], [2, "v", 0], [4, "b", go[5] ? go[5][0] : new Uint8Array(0)], [5, "m", []]]);
          return;
        }
        case 81: case 116: case 20: // same schema: pass the payload as it came
          if (b) deliverRaw(type, b);
          return;
      }
    }

    // Once its config is in, the 2016 UI registers every skin in the core with a "high" image
    // (Banana_hi.png). Those don't exist any more: the plain image (in the manifest's folder) is used,
    // and a skin with no image today keeps the one the shim registered.
    function hookRegisterSkin(core) {
      if (!core.registerSkin || core.registerSkin.__late) return;
      var reg = core.registerSkin;
      core.registerSkin = function (name, regName, url, flags, color) {
        if (typeof url === "string" && url.indexOf(CONFIG_BASE) === 0) {
          if (/uses_spine/.test(url)) return; // animated skin: no still image to draw
          var file = url.slice(url.lastIndexOf("/") + 1), plain = file.replace(/_hi(\.[A-Za-z0-9]+)$/, "$1");
          var base = skins.manifest && skins.manifest[plain];
          if (base) url = CONFIG_BASE + base + "/" + plain;
          else if (plain !== file) return; // no such image today
        }
        return reg.call(this, name, regName, url, flags, color);
      };
      core.registerSkin.__late = true;
    }

    // 2016 UI -> server
    function hookCore(core) {
      if (!core) return;
      hookRegisterSkin(core);
      if (!core.proxyMobileData || core.proxyMobileData.__late) return;
      core.proxyMobileData = function (bytes) {
        var u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes), type = 0;
        try { var env = pbDecode(u8), q = env[2] ? pbDecode(env[2][0]) : null; type = q && q[1] ? q[1][0] : 0; } catch (e) {}
        if (type === 10 || type === 30 || type === 31) return; // login and pings: done by the shim
        log("2016 UI ->", type);
        if (type === 110) awaitTimed();
        var sent = target === 2 ? !!(link2.send && link2.send(u8)) : sendAccount(u8);
        if (!sent) log("2016 UI message dropped (not connected)", type);
      };
      core.proxyMobileData.__late = true;
    }

    function logout() { lastLogin = logins[1] = null; history[1] = []; target = 1; clearTimeout(deliverTimer); }
    function logout2() { logins[2] = null; history[2] = []; if (target === 2) { target = 1; lastLogin = logins[1]; deliverLogin(); } }

    return { fromServer: fromServer, hookCore: hookCore, logout: logout, logout2: logout2, loginResponse: loginResponse, deliver: deliver,
      useAccount: useAccount, link2: link2, target: function () { return target; }, hasLogin: function (acc) { return !!logins[acc]; } };
  })();

  // an account's data kept up to date from its server's messages (the second cell's account uses
  // it; the first cell's goes through onAccountMessage). Returns true when something changed.
  function accountUpdate(u, type, req) {
    var b = req[type] && req[type][0];
    if (!u || !b) return false;
    if (type === 75) Account.walletUpdates(b).forEach(function (w) { u.wallet[w.productId] = w.amount; });
    else if (type === 81) (pbDecode(b)[1] || []).forEach(function (x) { var s = pbDecode(x); if (s[2] && s[2][0] === 1) u.skin = pbStr(s[3] && s[3][0]); });
    else if (type === 111) { var te = pbDecode(b); if (te[1]) { var ev = Account.timedEvent(te[1][0]); u.timed[ev.eventId] = ev.seconds; u.timedAt = Date.now(); } }
    else if (type === 113) {
      var br = pbDecode(b);
      if (br[1]) {
        var bi = Account.boostItem(br[1][0]);
        menu.syncBoosts(u);
        u.boosts = u.boosts.filter(function (x) { return x.productId !== bi.productId; });
        if (bi.seconds > 0) u.boosts.push(bi);
      }
    } else if (type === 62) { var go = pbDecode(b); if (go[5]) u.stats = Account.userStats(go[5][0]); }
    else return false;
    return true;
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
    acct.provider = provider; acct.token = token; acct.kicked = false; acct.refused = null;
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
    menu.update();
  }

  // ------------------------------------------------------------------ menu
  // The 2016 left column (coins, free coins, skins, boosts, shop, profile) was drawn by the
  // 2016 Miniclip UI from its own backend. It's driven here from today's account data instead.
  var menu = api.menu = (function () {
    var names = {}; // localization: product_name_skin_x -> "X"
    var BOOSTS = ["xp_boost_2x_1h", "xp_boost_2x_24h", "xp_boost_3x_1h", "xp_boost_3x_24h",
      "mass_boost_2x_1h", "mass_boost_2x_24h", "mass_boost_3x_1h", "mass_boost_3x_24h"];
    var overlay = null;

    function $() { return window.jQuery; }
    function user() { return !acct.kicked && acct.user; }
    function fmt(sec) {
      sec = Math.max(0, Math.floor(sec));
      var h = Math.floor(sec / 3600), m = Math.floor(sec % 3600 / 60), s = sec % 60;
      return (h ? h + ":" + (m < 10 ? "0" : "") : "") + m + ":" + (s < 10 ? "0" : "") + s;
    }
    function left(sec, at) { return sec - (Date.now() - at) / 1000; }
    function nameOf(id) {
      if (/^skin_custom/.test(id)) return "Custom skin";
      var n = names["product_name_" + id] || names[id + "_tag"];
      if (n) return n;
      return id.replace(/^skin_/, "").replace(/_/g, " ").replace(/\b\w/g, function (c) { return c.toUpperCase(); });
    }
    function skinImg(id) {
      var e = skins.book.byProduct[id];
      if (e && e.url) return e.url;
      if (e && e.spine && e.spinePng) { if (e.still) return e.still; spineStill(e).then(function () { update(); }).catch(function () {}); }
      if (/^skin_custom/.test(id)) return CUSTOM_SKINS + id + ".png";
      return null;
    }
    function hex(c) { return "#" + ("000000" + ((c || 0) >>> 0).toString(16)).slice(-6); }

    // boosts keep counting down between server updates
    function syncBoosts(u) {
      u = u || acct.user; if (!u) return;
      var now = Date.now(), dt = (now - (u.boostsAt || now)) / 1000;
      u.boosts = u.boosts.map(function (b) { return { productId: b.productId, seconds: b.seconds - dt }; })
        .filter(function (b) { return b.seconds > 0; });
      u.boostsAt = now;
    }

    function update() {
      var j = $(); if (!j) return;
      var u = user();
      document.documentElement.classList.toggle("late-account", !!u);
      if (!u || ui2016Active()) return; // the 2016 UI draws its own menu once it has the user
      j(".agario-wallet-label").text(u.wallet.coin || 0);
      // free coins
      var fc = left(u.timed.hourlyBonus || 0, u.timedAt);
      j("#freeCoins").prop("disabled", fc > 0).text(fc > 0 ? "Free coins in " + fmt(fc) : "Free Coins");
      // equipped skin on the skin button
      var img = u.skin && skinImg(u.skin), e = u.skin && skins.book.byProduct[u.skin];
      var $img = j("#skinButton img.circle");
      if (u.skin && u.skin !== "skin_empty") {
        if (img) $img.attr("src", img).css({ display: "", background: "" });
        else $img.attr("src", "data:image/gif;base64,R0lGODlhAQABAAAAACH5BAEKAAEALAAAAAABAAEAAAICTAEAOw==").css({ display: "", background: hex(e && e.color) });
        j("#skinButton .circle.big").hide();
      } else { $img.hide(); j("#skinButton .circle.big").show(); }
      // boost timers
      syncBoosts();
      ["xp", "mass"].forEach(function (kind) {
        var active = u.boosts.filter(function (b) { return b.productId.indexOf(kind + "_boost") === 0; })[0];
        var el = j(kind === "xp" ? "#boostButton" : "#massButton");
        el.find(".timer").text(active ? fmt(active.seconds) : "");
        el.find(".circle.small").toggle(!active);
      });
    }

    function close() { if (overlay) { overlay.remove(); overlay = null; } }
    function open(title, body) {
      close();
      overlay = document.createElement("div");
      overlay.className = "late-overlay";
      overlay.innerHTML = '<div class="agario-panel late-dialog"><button type="button" class="close late-close">&times;</button>' +
        '<h3 class="late-title"></h3><div class="late-body"></div></div>';
      overlay.querySelector(".late-title").textContent = title;
      overlay.querySelector(".late-body").appendChild(body);
      overlay.addEventListener("click", function (e) { if (e.target === overlay || e.target.classList.contains("late-close")) close(); });
      document.body.appendChild(overlay);
    }
    // which account a menu acts on: { u: user, send: payload -> bool, after: fn } (default: cell 1's)
    function main() { var u = user(); return u ? { u: u, send: sendAccount, after: update } : null; }
    function el(tag, cls, text) { var d = document.createElement(tag); if (cls) d.className = cls; if (text != null) d.textContent = text; return d; }

    function openSkins(who) {
      who = who || main(); if (!who) return;
      var u = who.u;
      var owned = Object.keys(u.wallet).filter(function (id) { return u.wallet[id] > 0 && skins.book.byProduct[id] || /^skin_custom/.test(id) && u.wallet[id] > 0; });
      owned.sort(function (a, b) {
        var ca = /^skin_custom/.test(a), cb = /^skin_custom/.test(b);
        return ca !== cb ? (ca ? 1 : -1) : nameOf(a).localeCompare(nameOf(b));
      });
      var body = el("div");
      body.appendChild(el("p", "late-hint", owned.length ? "Your skins (" + owned.length + "). Click one to use it from your next spawn." : "You don't own any skins yet."));
      var grid = el("div", "late-grid");
      ["skin_empty"].concat(owned).forEach(function (id) {
        var cell = el("button", "late-item" + (u.skin === id || (!u.skin && id === "skin_empty") ? " late-in-use" : ""));
        cell.type = "button";
        var pic = el("div", "late-pic"), src = id === "skin_empty" ? null : skinImg(id), e = skins.book.byProduct[id];
        if (src) pic.style.backgroundImage = "url(\"" + src + "\")";
        else pic.style.background = id === "skin_empty" ? "#ddd" : hex(e && e.color);
        cell.appendChild(pic);
        cell.appendChild(el("span", "late-name", id === "skin_empty" ? "No skin" : nameOf(id) + (e && e.spine ? " (animated)" : "")));
        cell.addEventListener("click", function () {
          if (!who.send(Account.equipSkin(id))) { alert("Not connected to a server yet. Try again in a moment."); return; }
          if (id !== "skin_empty") ensureSkin("skin", "%" + id.replace(/^skin_/, ""));
          u.skin = id; if (who.after) who.after();
          var prev = grid.querySelector(".late-in-use"); if (prev) prev.classList.remove("late-in-use");
          cell.classList.add("late-in-use");
        });
        grid.appendChild(cell);
      });
      body.appendChild(grid);
      open("Skins" + (who.label ? " · " + who.label : ""), body);
    }

    function openBoosts(who) {
      who = who || main(); if (!who) return;
      var u = who.u;
      syncBoosts(u);
      var body = el("div");
      body.appendChild(el("p", "late-hint", "Boosts you own. Click one to start it."));
      var grid = el("div", "late-grid");
      BOOSTS.forEach(function (id) {
        var n = u.wallet[id] || 0, active = u.boosts.filter(function (b) { return b.productId === id; })[0];
        var cell = el("button", "late-item" + (active ? " late-in-use" : ""));
        cell.type = "button"; cell.disabled = !n && !active;
        var pic = el("div", "late-pic");
        pic.style.backgroundImage = "url(\"mc/img/" + (id.indexOf("xp") === 0 ? "xp" : "mass") + "boost_" + (id.indexOf("3x") > 0 ? "3x" : "2x") + "_shop.png\")";
        cell.appendChild(pic);
        cell.appendChild(el("span", "late-name", nameOf(id).replace(/ Tag$/, "") + (active ? " · " + fmt(active.seconds) : " · x" + n)));
        cell.addEventListener("click", function () {
          if (!n || active) return;
          if (!who.send(Account.activateBoost(id))) { alert("Not connected to a server yet. Try again in a moment."); return; }
          close();
        });
        grid.appendChild(cell);
      });
      body.appendChild(grid);
      open("Boosts" + (who.label ? " · " + who.label : ""), body);
    }

    function openStats(who) {
      who = who || main(); if (!who) return;
      var u = who.u;
      var s = u.stats || {};
      var body = el("div");
      var t = el("table", "table late-stats");
      [["Level", u.level], ["XP", u.xp + " / " + (xpNeeded(u.level) || "?")], ["Games played", s.gamesPlayed],
        ["Highest mass", s.highestMass], ["Most cells eaten", s.mostCellsEaten], ["Longest time alive", fmt(s.longestTimeAlive || 0)],
        ["Total mass eaten", s.massConsumed], ["All-time score", s.allTimeScore]].forEach(function (r) {
        var tr = el("tr"); tr.appendChild(el("td", null, r[0])); tr.appendChild(el("td", "late-val", r[1] == null ? "-" : String(r[1]))); t.appendChild(tr);
      });
      body.appendChild(t);
      open(u.name || "Profile", body);
    }

    function claimFreeCoins(who) {
      who = who || main(); if (!who) return;
      var u = who.u;
      if (left(u.timed.hourlyBonus || 0, u.timedAt) > 0) return;
      if (!who.send(Account.claimTimed("hourlyBonus"))) alert("Not connected to a server yet. Try again in a moment.");
    }

    // The 2016 buttons open the 2016 shop/profile (dead backend: it locks up). Take the clicks first.
    var routes = [
      ["#freeCoins", claimFreeCoins], ["#openShopBtn", openSkins], ["#skinButton", openSkins],
      ["#boostButton", openBoosts], ["#massButton", openBoosts], [".agario-profile-picture", openStats],
      [".agario-profile-name", openStats], [".agario-wallet-plus", function () {}]
    ];
    document.addEventListener("click", function (e) {
      if (!e.target || !e.target.closest || ui2016Active()) return;
      for (var i = 0; i < routes.length; i++) {
        if (e.target.closest(routes[i][0])) {
          e.stopImmediatePropagation(); e.preventDefault();
          if (user()) routes[i][1]();
          return;
        }
      }
    }, true);
    document.addEventListener("keydown", function (e) { if (e.keyCode === 27 && overlay) close(); }, true);

    var css = document.createElement("style");
    css.textContent =
      "#blocker,#coins-blocker,.agario-wallet-plus{display:none!important}" +
      "#freeCoins[disabled]{opacity:.75}" +
      ".agario-profile-picture,.agario-profile-name{cursor:pointer}" +
      ".late-overlay{position:fixed;inset:0;z-index:1000;background:rgba(0,0,0,.5);display:flex;align-items:center;justify-content:center}" +
      ".late-dialog{position:relative!important;width:560px!important;max-width:calc(100vw - 32px)!important;max-height:80vh!important;" +
      "overflow:auto!important;padding:16px 20px!important;margin:0!important;font-size:14px!important;left:auto!important;top:auto!important}" +
      ".late-dialog .late-title{font-size:22px!important}.late-dialog td{font-size:14px!important}" +
      ".late-close{position:absolute;right:12px;top:8px}.late-title{margin:0 0 6px;text-align:center}.late-hint{color:#777;text-align:center}" +
      ".late-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(100px,1fr));gap:10px}" +
      ".late-item{border:2px solid #ddd;border-radius:6px;background:#fff;padding:6px;cursor:pointer;display:flex;flex-direction:column;align-items:center}" +
      ".late-item:hover{border-color:#5bc0de}.late-item[disabled]{opacity:.4;cursor:default}.late-in-use{border-color:#5cb85c}" +
      ".late-pic{width:72px;height:72px;border-radius:50%;background-size:cover;background-position:center}" +
      ".late-name{font-size:12px;margin-top:4px;text-align:center;word-break:break-word}" +
      ".late-stats td{padding:4px 8px}.late-val{text-align:right;font-weight:bold}";
    (document.head || document.documentElement).appendChild(css);

    setInterval(function () { if (user()) update(); }, 1000);

    // a way back to today's site (agar.io redirects here otherwise)
    document.addEventListener("DOMContentLoaded", function () {
      var f = document.querySelector(".tosBox.left center");
      if (!f) return;
      f.appendChild(document.createTextNode(" | "));
      var a = el("a", "text-muted", "Modern agar.io");
      a.href = "/?modern";
      f.appendChild(a);
    });

    // product names (optional)
    var cidP = null;
    function loadNames(cid) {
      if (cidP) return; cidP = cid;
      clientTexts(cid).then(function (j) {
        var t = j && (j.texts || j.strings || j);
        if (t && typeof t === "object") for (var k in t) if (typeof t[k] === "string") names[k] = t[k];
      }).catch(function () {});
    }

    return { update: update, syncBoosts: syncBoosts, loadNames: loadNames, openSkins: openSkins, openBoosts: openBoosts, openStats: openStats,
      claimFreeCoins: claimFreeCoins, skinImg: skinImg, fmt: fmt, left: left, hex: hex };
  })();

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
    window.FB.login(onFacebook, { scope: "public_profile,email,user_friends", auth_type: "rerequest" });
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
    ui2016.logout();
    clearLogin();
  }, true);

  // In 2016 the UI's images were on agar.io itself. Now they come from the asset host (jsDelivr or the
  // extension) and Miniclip's config servers, and OpenFL reads their pixels (getImageData): without
  // crossOrigin the canvas is tainted and the skins screen stops building. Those hosts all send CORS.
  // Miniclip's only send it to requests with an Origin header and don't say "Vary: Origin", so a copy
  // the browser cached from a plain load (today's site, the 2016 core before this) has no CORS header
  // and the image fails, in the shop and in game: CORS loads get their own URL (?late2016=cors).
  (function () {
    var d = Object.getOwnPropertyDescriptor(HTMLImageElement.prototype, "src");
    if (!d || !d.set) return;
    var assetOrigin = "";
    try { assetOrigin = new URL(document.baseURI).origin; } catch (e) {}
    var miniclip = /^https:\/\/[a-z0-9.-]+\.miniclippt\.com\//, jsdelivr = /^https:\/\/cdn\.jsdelivr\.net\//;
    Object.defineProperty(HTMLImageElement.prototype, "src", {
      configurable: true, enumerable: d.enumerable, get: d.get,
      set: function (v) {
        if (typeof v === "string" && !/^(data|blob):/.test(v)) {
          var abs = v;
          try { abs = new URL(v, document.baseURI).href; } catch (e) {}
          if (miniclip.test(abs)) {
            if (this.crossOrigin == null) this.crossOrigin = "anonymous";
            if (!/[?&]late2016=cors/.test(abs)) v = abs + (abs.indexOf("?") < 0 ? "?" : "&") + "late2016=cors";
          } else if (this.crossOrigin == null && (jsdelivr.test(abs) || (assetOrigin && assetOrigin !== location.origin && abs.indexOf(assetOrigin + "/") === 0))) {
            this.crossOrigin = "anonymous";
          }
        }
        return d.set.call(this, v);
      }
    });
  })();

  // TapResearch's survey SDK isn't loaded (master.js's TRModule calls it when a user logs in)
  if (!window.TapResearch) window.TapResearch = { init: function () {}, showSurvey: function () {}, hasSurvey: function () { return false; } };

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

  // ---- guests: the shop/coins panels need an account, hide them instead of a panel stuck on "Connecting".
  // The 300x250 ad panel under the menu holds the server list (see servers below); the 728x90 bottom
  // banner was only an ad.
  (function () {
    var css = document.createElement("style");
    css.textContent = "html:not(.late-account) .agario-panel-freecoins,html:not(.late-account) .agario-shop-panel," +
      "html:not(.late-account) .agario-wallet-container,#adsBottom{display:none!important}" +
      "#adbg{display:none!important}" +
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
        var pick = state.pick;
        if (pick && pick.region === rm.region && pick.mode === rm.mode) {
          state.endpoint = pick.ep;
          log("findServer: the server picked in the list", pick.ep);
          return reply(opts, Promise.resolve({ ip: state.endpoint, token: null }));
        }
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
      if (/\/getLatestID$/.test(url)) return reply(opts, configFor2016());
      if (/\/elections\//.test(url)) return reply(opts, Promise.reject(new Error("not available: " + url)));
      return orig.apply(this, arguments);
    };
    $.ajax.__late = true;
  }

  // ---- WebSocket replacement used by the 2016 core
  var RealWS = window.WebSocket;

  // ---- server list (in the ad panel under the menu): every server of the region and mode, found by
  // asking findServer a few times (the master hands them out in turn: 20 asks found the same 5 FFA
  // servers in EU-London as 40), each with its top 3 from a short look (one server at a time, a
  // connection of ~3 s). Clicking one plays there: findServer answers with it from then on (after a
  // death too) while the region and mode stay the same.
  var servers = api.servers = (function () {
    var list = [], key = "", scanning = false, box = null, status = null, probeQ = [], probing = false, note = "";
    function curKey() { return state.region + state.mode; }
    function shortName(ep) { var m = /\/([0-9-]+)$/.exec(ep); return m ? m[1].replace(/-/g, ".") : ep; }
    function scan() {
      if (scanning || !state.region || !state.mode) return;
      // a party has one server, made for it (createToken/getToken): there is no list of parties to join
      if (state.mode === ":party") { list = []; key = curKey(); note = "A party plays on its own server: friends join it with the party code."; render(); return; }
      note = "";
      scanning = true; key = curKey();
      var region = state.region, mode = state.mode, found = {}, asks = 0;
      render("Looking for servers…");
      function batch() {
        var ps = [];
        for (var i = 0; i < 6; i++) ps.push(masterPost("v4/findServer", bouncerBody(region, mode)).then(function (j) {
          var ep = endpointOf(j); found[ep] = (found[ep] || 0) + 1;
        }).catch(function () {}));
        asks += 6;
        return Promise.all(ps).then(function () { return asks < 24 ? batch() : null; });
      }
      batch().then(function () {
        scanning = false;
        if (curKey() !== region + mode) { scan(); return; }
        var old = {};
        list.forEach(function (e) { old[e.ep] = e; });
        list = Object.keys(found).sort().map(function (ep) { return old[ep] || { ep: ep, top: null }; });
        render(list.length ? "" : "No servers found.");
        probeQ = list.slice(); probeNext();
      });
    }
    // a server's leaderboard: connect, read the first one, close
    function probeNext() {
      if (probing) return;
      var e = probeQ.shift(); if (!e) return;
      if (e.ep === state.endpoint && state.socket && state.socket.readyState === 1) { probeNext(); return; } // ours: from the game
      probing = true;
      var t = new Translator(e.ep), ws, done = false;
      function finish() {
        if (done) return; done = true; probing = false; e.tried = true;
        try { ws.onmessage = ws.onclose = ws.onerror = null; ws.close(); } catch (er) {}
        render(); setTimeout(probeNext, 200);
      }
      try { ws = new RealWS("wss://" + e.ep); } catch (er) { finish(); return; }
      ws.binaryType = "arraybuffer";
      ws.onopen = function () { Translator.handshake().forEach(function (p) { ws.send(p); }); };
      ws.onmessage = function (m) {
        var out; try { out = t.fromServer(m.data); } catch (er) { return; }
        out.toServer.forEach(function (p) { if (ws.readyState === 1) ws.send(p); });
        out.toCore.forEach(function (b) { if (b[0] === 49) { e.top = topOf(b); e.at = Date.now(); finish(); } });
      };
      ws.onclose = ws.onerror = finish;
      setTimeout(finish, 3500);
    }
    function topOf(b) { // 2016 leaderboard 49: u32 count, then u32 flag + UTF-8 name \0
      var r = new Reader(b, 1), n = r.u32(), out = [];
      for (var i = 0; i < n && r.left() > 4; i++) {
        r.u32();
        var nb = r.strBytes(), name = "";
        try { name = utf8dec ? utf8dec.decode(nb) : String.fromCharCode.apply(null, nb); } catch (er) {}
        out.push(name || "An unnamed cell");
      }
      return out;
    }
    // our own server's leaderboard, from the game itself
    function onBoard(b) {
      var e = list.filter(function (x) { return x.ep === state.endpoint; })[0];
      if (!e) return;
      var now = Date.now();
      if (e.at && now - e.at < 2000) return;
      e.top = topOf(b); e.at = now; render();
    }
    function pick(ep) {
      state.pick = { region: state.region, mode: state.mode, ep: ep };
      render();
      if (ep === state.endpoint && state.socket && state.socket.readyState === 1) return;
      log("server list: playing on", ep);
      // through the 2016 UI: it disconnects, asks findServer (answered with this one, above) and
      // connects; connecting the core here as well made the two race
      if (window.MC && typeof MC.findServer === "function") { MC.findServer(state.region, state.mode); return; }
      state.endpoint = ep;
      if (window.core && typeof window.core.connect === "function") window.core.connect("wss://" + ep);
    }
    function esc(x) { return String(x).replace(/[&<>"]/g, function (c) { return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]; }); }
    function render(msg) {
      if (!box) return;
      var mode = { ":ffa": "FFA", ":teams": "Teams", ":experimental": "Experimental", ":party": "Party" }[state.mode] || state.mode || "";
      var h = '<div class="late-sv-head"><b>Servers</b> <span>' + esc((state.region || "") + " · " + mode) + '</span>' +
        '<button type="button" class="btn btn-xs btn-default late-sv-scan">' + (scanning ? "…" : "Refresh") + '</button></div>';
      if (msg || note) h += '<div class="late-sv-msg">' + esc(msg || note) + '</div>';
      list.forEach(function (e, i) {
        var cur = e.ep === state.endpoint;
        var top = e.top ? (e.top.length ? e.top.slice(0, 3).map(esc).join(", ") : "empty") : e.tried ? "no answer" : "…";
        h += '<div class="late-sv' + (cur ? " late-sv-cur" : "") + '" data-ep="' + esc(e.ep) + '" title="' + esc(e.ep) + '">' +
          '<b>' + (i + 1) + '</b> <span class="late-sv-ip">' + esc(shortName(e.ep)) + '</span>' + (cur ? ' <i>playing</i>' : "") +
          '<div class="late-sv-top">' + top + '</div></div>';
      });
      if (status === h) return;
      status = h; box.innerHTML = h;
    }
    document.addEventListener("DOMContentLoaded", function () {
      var panel = document.getElementById("advertisement");
      if (!panel) return;
      var css = document.createElement("style");
      css.textContent = "#advertisement small[data-itr=page_advertisement]{display:none!important}" +
        "#lateServers{width:300px;max-height:250px;overflow-y:auto;text-align:left;font:13px Ubuntu,Arial,sans-serif;margin-bottom:10px}" +
        ".late-sv-head{display:flex;align-items:center;gap:6px;margin-bottom:6px}.late-sv-head span{flex:1;color:#777;font-size:12px}" +
        ".late-sv-msg{color:#777;padding:6px 0}" +
        ".late-sv{border:1px solid #ddd;border-radius:4px;padding:4px 7px;margin-bottom:4px;cursor:pointer;line-height:1.3}" +
        ".late-sv:hover{border-color:#5bc0de;background:#f5fbfd}.late-sv-cur{border-color:#5cb85c;background:#f3faf3}" +
        ".late-sv i{color:#5cb85c;font-style:normal;font-size:11px}.late-sv-ip{color:#555}" +
        ".late-sv-top{color:#888;font-size:11px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}";
      document.head.appendChild(css);
      box = document.createElement("div");
      box.id = "lateServers";
      var center = panel.querySelector("center") || panel;
      center.insertBefore(box, center.firstChild);
      box.addEventListener("click", function (ev) {
        var el = ev.target;
        if (el.closest && el.closest(".late-sv-scan")) { scan(); return; }
        var row = el.closest && el.closest(".late-sv");
        if (row) pick(row.getAttribute("data-ep"));
      });
      render("Looking for servers…");
      // a new region or mode: scan again; the panel follows the server we're on
      setInterval(function () {
        if (state.region && state.mode && curKey() !== key) scan();
        else render();
      }, 1000);
    });
    return { scan: scan, pick: pick, list: function () { return list; }, onBoard: onBoard };
  })();

  // One socket as the 2016 core sees it. Behind it: one connection ("box") to the game server,
  // or two with multibox. The core only ever sees the active box's world; what it sends (mouse,
  // split, eject, spawn) goes to the active box. Box 0 is the connection the core asked for; its
  // translator and socket stay at _t / _ws (the account code sends through them).
  // One colour per player for every connection to this server (public servers colour a player
  // differently on each): the first colour seen for a player id is the one all of them use.
  function sharedColor(pid, rgb) {
    var tb = state.pidColors || (state.pidColors = {});
    return tb[pid] || (tb[pid] = rgb);
  }
  function LateSocket(url) {
    var self = this;
    state.pidColors = {};
    this.url = url; this.protocol = ""; this.extensions = ""; this.bufferedAmount = 0;
    this.binaryType = "arraybuffer"; this.readyState = 0;
    this.onopen = this.onmessage = this.onclose = this.onerror = null;
    this._ls = {};
    this.boxes = [];
    this.active = 0;
    state.socket = this;
    var b0 = this._box0(false);
    b0.ws.onopen = function () {
      Translator.handshake().forEach(function (p) { b0.ws.send(p); });
      self.readyState = 1;
      self._fire("open", { type: "open" });
      multibox.attach(self);
      fullmap.start(self);
      if (state.mode !== ":party" && (multibox.active() || fullmap.active())) {
        // the others find their frame from what this one sees: the top player, like them, until Play
        self._holdUntil = Date.now() + 4500;
        self._sendTo(b0, new Uint8Array([1]));
      }
    };
  }
  LateSocket.CONNECTING = 0; LateSocket.OPEN = 1; LateSocket.CLOSING = 2; LateSocket.CLOSED = 3;

  // box 0: the first cell's connection (its account logs in; when it closes, the whole socket
  // closes). restart: a new one for the first cell while the second plays on (Z, see restartBox)
  LateSocket.prototype._box0 = function (restart) {
    var self = this;
    var b0 = this._box(0, onAccountMessage, function (t, res) {
      // a restarted one on a public server looks at the top player first, to find its frame
      if (t.calibrate) t.fromCore(new Uint8Array([1])).toServer.forEach(function (p) { res.toServer.push(p); });
      if (acct.token && !acct.kicked && !acct.refused) { res.toServer.push(t.sendApp(Account.loginRequest(acct.provider, acct.token))); log("login sent (" + acct.provider + ")"); }
    }, restart);
    this._t = b0.t; this._ws = b0.ws;
    if (restart) b0.ws.onopen = function () { Translator.handshake().forEach(function (p) { b0.ws.send(p); }); };
    b0.ws.onerror = function () { self._fire("error", { type: "error" }); };
    b0.ws.onclose = function (e) {
      self.readyState = 3;
      log("closed", e.code, e.reason, JSON.stringify(b0.t.stats));
      self._closeBox(1);
      if (state.socket === self) fullmap.stop();
      self._fire("close", { type: "close", code: e.code, reason: e.reason, wasClean: e.wasClean });
    };
    return b0;
  };
  // Z with multibox: only the cell being played gets a new connection (and spawns again, with the
  // same nick); the other cell plays on. Its old cells leave the screen.
  LateSocket.prototype.restartBox = function (idx) {
    var self = this, old = this.boxes[idx], other = this.boxes[1 - idx];
    if (this.readyState !== 1 || !old || !other || other.cal) return false;
    var spawn = multibox.spawnPacket(), wasActive = this.active === idx;
    if (!this.refBorder && this.boxes[0] && !this.boxes[0].cal && this.boxes[0].t.border) this.refBorder = this.boxes[0].t.border.slice();
    var gone = old.own();
    log("restart cell", idx + 1, "(" + gone.length + " cells)");
    if (idx === 1) {
      this._closeBox(1);
      if (gone.length) this._dropFromCore(gone, true);
      multibox.attach(this);
    } else {
      this._closeBox(0);
      if (gone.length) this._dropFromCore(gone, true);
      // the core now holds the second connection's world
      var known = this.known = {}, owner = this.owner = {};
      for (var id in other.world.cells) { known[id] = 1; owner[id] = 1; }
      this._box0(true);
    }
    var nb = this.boxes[idx], t0 = Date.now();
    (function wait() {
      if (state.socket !== self || self.boxes[idx] !== nb || Date.now() - t0 > 15000) return;
      if (nb.ws.readyState !== 1 || !nb.t.ready || nb.cal) { setTimeout(wait, 100); return; }
      if (spawn) self._sendTo(nb, spawn);
      if (wasActive) self.switchTo(idx);
    })();
    return true;
  };

  // a connection to the current game server: socket + translator + a copy of its world
  LateSocket.prototype._box = function (idx, onApp, onReady, restart) {
    var self = this, ep = state.endpoint;
    var t = new Translator(ep), world = new World();
    var box = { idx: idx, t: t, world: world, ws: null, wasAlive: false, ids: { alias: {}, claimed: {} } };
    // our cells as the core knows them (ids may be the other connection's, see aliasIds)
    box.own = function () { return t.ownIds.map(function (id) { var c = box.ids.alias[id]; return c === undefined ? id : c; }); };
    // leaderboard: the other cell's player is us too (red)
    t.lbOther = function (pid) { var ob = self.boxes[1 - idx]; return !!(ob && ob.t.playerId && ob.t.playerId === pid); };
    t.normalize = true; // both connections in one frame (see Translator.normalize)
    t.colorFor = sharedColor;
    // public servers mirror the map per connection: the second one waits for its frame
    if ((idx !== 0 || restart) && state.mode !== ":party") { t.calibrate = true; box.cal = new World(); box.calSince = Date.now(); }
    t.onCaptcha = function () { console.warn("[late2016] server asked for a captcha (session rejected)."); };
    t.onCell = onCell;
    t.onApp = onApp;
    t.onReady = function (res) { onReady(t, res); };
    var full = "wss://" + ep + (state.partyToken ? "?party_id=" + encodeURIComponent(state.partyToken) : "");
    log("connect" + (idx ? " (cell 2)" : ""), full);
    var ws = box.ws = new RealWS(full);
    ws.binaryType = "arraybuffer";
    // its frame found: what it saw so far, in the common frame, goes through as if just received
    box.calibrated = function (xf) {
      var w0 = box.cal;
      if (!w0) return;
      box.cal = null;
      t.setXf(xf);
      w0.snapshot(t.ownIds).forEach(function (p) { handle(xfPacket(p, xf)); });
    };
    ws.onmessage = function (e) {
      var out;
      try { out = t.fromServer(e.data); } catch (err) { console.warn("[late2016] rx error", err); return; }
      for (var i = 0; i < out.toServer.length; i++) ws.send(out.toServer[i]);
      for (var j = 0; j < out.toCore.length; j++) {
        if (box.cal) { box.cal.apply(out.toCore[j]); continue; } // in its own frame: kept for later
        handle(out.toCore[j]);
      }
    };
    function handle(b) {
      {
        var op = b[0];
        var ob = self.boxes[1 - idx];
        if (op === 16 || op === 32 || op === 18) aliasIds(b, box.ids, ob ? ob.world : null);
        world.apply(b);
        var other = self.boxes[1 - idx], merged = !!(other && self.boxes[idx] === box && self.known);
        if (op === 16) {
          self._toCore(merged ? mergeForCore(b, idx, [self.boxes[0] && self.boxes[0].world, self.boxes[1] && self.boxes[1].world],
            [self.boxes[0] && self.boxes[0].own(), self.boxes[1] && self.boxes[1].own()], self.known, self.owner,
            { dead: self.dead || (self.dead = {}), ownEver: self.ownEver || (self.ownEver = {}) }) : b);
          // after the packet that still names them: duplicates of one cell leave (see dedupeBoxes)
          if (merged) self._dropFromCore(dedupeBoxes(self.boxes, self.known));
          var now = Date.now();
          if (merged && now - (self._ghostAt || 0) >= 250) {
            self._ghostAt = now;
            // our cells as the core has them (not only what it got through op 32 and still shows:
            // an id on its own-id list that comes back in an update is ours again)
            var coreOwn = self._coreOwnNow();
            var groups = self.boxes.map(function (bx) { return bx ? bx.own().filter(function (o) { return coreOwn[o]; }) : []; });
            var stuck = stuckOwn(self.track || {}, groups, now);
            if (stuck.length) {
              log("multibox: ghost", stuck.join(","), "stuck (not moving while the rest of its cell moves)");
              self._removeFromCore(stuck, true);
              stuck.forEach(function (g) { delete coreOwn[g]; });
            }
            self._heapGhosts(now);
            var why = {}, ghosts = findGhosts(coreOwn, self.ghostSince || (self.ghostSince = {}), self.boxes, now, why);
            if (ghosts.length) {
              ghosts.forEach(function (g) {
                var where = self.boxes.map(function (bx, i) {
                  var c = bx && bx.world.cells[g];
                  return "c" + (i + 1) + (c ? "[size " + c.size + ", " + (bx.world.tick - c.t) + " ticks ago" + (bx.own().indexOf(g) >= 0 ? ", ours" : "") + "]" : "[-]");
                }).join(" ");
                log("multibox: ghost", g, why[g], where);
              });
              self._dropFromCore(ghosts, true);
            }
          }
        }
        else if (op === 32) self._toCore(b);                        // our cells, from either connection
        else if (op === 20) {
          // "clear our cells" (sent on respawn): the core clears them all, the other connection's
          // come straight back
          self._toCore(b);
          if (merged) other.own().forEach(function (oid) { self._toCore(new Writer().u8(32).u32(oid).out()); });
        }
        else if (op === 18) { if (merged) self._resetMerged(idx); else self._toCore(b); }
        else if (op === 64) { if (!merged || idx === 0) self._toCore(b); } // same border for both
        else if (self.active === idx || !merged) self._toCore(b);  // leaderboard, teams, camera: the played cell's
        if (op === 49 && idx === 0) servers.onBoard(b); // the server list shows our server's top 3 from here
        if (op === 16 || op === 32 || op === 18 || op === 20) {
          var alive = t.ownIds.length > 0;
          if (box.wasAlive && !alive) {
            // the played cell died while the other lives: play the other one (the dead one
            // only comes back with Tab)
            if (self.active === idx) multibox.onDeath(self, idx);
          }
          box.wasAlive = alive;
        }
      }
    }
    this.boxes[idx] = box;
    return box;
  };
  LateSocket.prototype._toCore = function (b) {
    // what the core has as our cells (see findGhosts)
    var op = b[0], co = this.coreOwn || (this.coreOwn = {});
    if (op === 32 && b.length >= 5) {
      var oid = new DataView(b.buffer, b.byteOffset, b.byteLength).getUint32(1, true);
      co[oid] = 1;
      (this.ownEver || (this.ownEver = {}))[oid] = 1; // on the core's own-id list until 20/18
    } else if (op === 18 || op === 20) {
      this.coreOwn = {}; this.ownEver = {}; this.track = {}; this.stuck = {};
      if (op === 18) { this.dead = {}; this.coreCells = {}; fullmap.onCoreReset(); }
    } else if (op === 16) {
      // what the core holds (any cell), and where our cells were last sent (see stuckOwn)
      var up = cellUpdates(b), cc = this.coreCells || (this.coreCells = {}), tr = this.track || (this.track = {});
      var st = this.stuck || (this.stuck = {}), ever = this.ownEver || {}, now = Date.now(), again = [];
      up.gone.forEach(function (g) { delete co[g]; delete cc[g]; delete tr[g]; });
      up.cells.forEach(function (c) {
        cc[c.id] = 1;
        var s = st[c.id];
        if (s) {
          // a stuck piece sent again: out again while it stays where it was, back once it moves
          if (Math.abs(c.x - s.x) + Math.abs(c.y - s.y) <= 1) { again.push(c.id); return; }
          delete st[c.id];
        }
        if (!ever[c.id]) return;
        var t = tr[c.id];
        if (!t || Math.abs(c.x - t.x) + Math.abs(c.y - t.y) > 1) tr[c.id] = { x: c.x, y: c.y, changed: now };
      });
      this._fire("message", { type: "message", data: b.buffer.byteLength === b.length ? b.buffer : b.slice().buffer });
      if (again.length) this._removeFromCore(again);
      return;
    }
    this._fire("message", { type: "message", data: b.buffer.byteLength === b.length ? b.buffer : b.slice().buffer });
  };
  // The last word on ghosts: the cells the core's camera follows, read from its memory (see
  // api.coreCells). One that isn't a live cell of ours on either connection (in its world and on its
  // list of our cells) for 0.7 s is removed and kept out; if the core still has it as ours 0.6 s
  // later, it's taken off the camera's list in the core's memory.
  LateSocket.prototype._heapGhosts = function (now) {
    var cells = api.coreCells ? api.coreCells() : null;
    if (!cells) return;
    var self = this, seen = {}, hg = this.heapGhost || (this.heapGhost = {});
    var owns = this.boxes.map(function (b) { var o = {}; if (b) b.own().forEach(function (id) { o[id] = 1; }); return o; });
    cells.forEach(function (c) {
      var live = self.boxes.some(function (b, i) { return b && owns[i][c.id] && b.world.cells[c.id]; });
      if (live) return;
      seen[c.p] = 1;
      var g = hg[c.p] || (hg[c.p] = { id: c.id, since: now, removed: 0 });
      if (g.id !== c.id) { g.id = c.id; g.since = now; g.removed = 0; }
      if (!g.removed && now - g.since >= 700) {
        g.removed = now;
        log("multibox: ghost", c.id, "followed by the camera but not a live cell of ours (size " + Math.round(c.r) + ")");
        self._dropFromCore([c.id], true);
      } else if (g.removed && now - g.removed >= 600) {
        var ok = api.coreRemoveOwn && api.coreRemoveOwn(c.p);
        log("multibox: ghost", c.id, "still followed after its removal: taken off the camera's list", ok);
        g.removed = now;
      }
    });
    for (var p in hg) if (!seen[p]) delete hg[p];
  };
  LateSocket.prototype._framesPending = function () {
    return !!(this.boxes[1] && this.boxes[1].cal) || fullmap.pending().length > 0;
  };
  // straight to the core, without the bookkeeping of our own cells (full map: other players' cells)
  LateSocket.prototype._toCoreRaw = function (b) {
    this._fire("message", { type: "message", data: b.buffer.byteLength === b.length ? b.buffer : b.slice().buffer });
  };
  // the core's own cells right now: on screen and on its own-id list (op 32, until 20/18)
  LateSocket.prototype._coreOwnNow = function () {
    var out = {}, ever = this.ownEver || {}, cc = this.coreCells || {};
    for (var id in ever) if (cc[id]) out[id] = 1;
    return out;
  };
  // take cells out of the core without marking them dead: a real one comes back as a new cell
  // with the next update that names it (stuck ones only once they move: see _toCore)
  LateSocket.prototype._removeFromCore = function (ids, stuck) {
    var known = this.known, owner = this.owner, tr = this.track || {}, st = this.stuck || (this.stuck = {});
    ids.forEach(function (g) {
      if (known) delete known[g];
      if (owner) delete owner[g];
      if (stuck && tr[g]) st[g] = { x: tr[g].x, y: tr[g].y };
    });
    var w = new Writer().u8(16).u8(0).u8(0).u32(0).u8(ids.length & 255).u8(ids.length >> 8);
    ids.forEach(function (g) { w.u32(g); });
    this._toCore(w.out());
  };
  // remove cells from the core: duplicates (only ids it shows) or ghosts of our cells (always)
  LateSocket.prototype._dropFromCore = function (ids, ghosts) {
    var known = this.known, owner = this.owner, gone = [];
    for (var i = 0; i < ids.length; i++) {
      if (ghosts || (known && known[ids[i]])) gone.push(ids[i]);
      if (known) delete known[ids[i]];
      if (owner) delete owner[ids[i]];
      if (ghosts) (this.dead || (this.dead = {}))[ids[i]] = 1; // and not back (see mergeForCore)
    }
    if (!gone.length) return;
    log("multibox: removed", gone.length, ghosts ? "ghost cell(s) of ours" : "duplicate cell(s)", gone.join(","));
    var w = new Writer().u8(16).u8(0).u8(0).u32(0).u8(gone.length & 255).u8(gone.length >> 8);
    gone.forEach(function (g) { w.u32(g); });
    this._toCore(w.out());
  };
  LateSocket.prototype._sendTo = function (box, u8) {
    if (!box || !box.ws || box.ws.readyState !== 1) return;
    var out = box.t.fromCore(u8);
    for (var i = 0; i < out.toServer.length; i++) box.ws.send(out.toServer[i]);
  };
  // multibox starts: the core knows exactly box 0's world so far
  LateSocket.prototype._startMerge = function () {
    var known = this.known = {}, owner = this.owner = {};
    var b0 = this.boxes[0];
    if (b0) for (var id in b0.world.cells) { known[id] = 1; owner[id] = 0; }
  };
  // a connection went (multibox off, dropped): cells only it saw leave the core
  LateSocket.prototype._closeBox = function (idx) {
    var box = this.boxes[idx];
    if (!box) return;
    this.boxes[idx] = null;
    box.ws.onmessage = box.ws.onclose = box.ws.onerror = null;
    try { box.ws.close(); } catch (e) {}
    var rest = this.boxes[1 - idx], gone = [];
    for (var id in box.world.cells) if (!rest || !rest.world.cells[id]) gone.push(+id);
    if (gone.length && this.readyState === 1) {
      var w = new Writer().u8(16).u8(0).u8(0).u32(0).u8(gone.length & 255).u8(gone.length >> 8);
      gone.forEach(function (g) { w.u32(g); });
      this._toCore(w.out());
    }
    this.known = null;
    if (this.active === idx) { this.active = 1 - idx; multibox.onSwitch(this); }
  };
  // a connection reset its world (18): clear the core, put the other connection's world back
  LateSocket.prototype._resetMerged = function (idx) {
    var other = this.boxes[1 - idx];
    this._toCore(new Uint8Array([18]));
    this.known = {}; this.owner = {};
    if (!other) return;
    var snap = other.world.snapshot(other.own());
    for (var i = 0; i < snap.length; i++) {
      var p = snap[i];
      if (p[0] === 49 || p[0] === 50) continue;
      this._toCore(p);
    }
    for (var id in other.world.cells) { this.known[id] = 1; this.owner[id] = 1 - idx; }
  };
  // which cell the mouse, splits and feeds go to (both stay on screen)
  LateSocket.prototype.switchTo = function (idx) {
    var box = this.boxes[idx];
    if (!box || idx === this.active) return false;
    this.active = idx;
    multibox.onSwitch(this);
    return true;
  };
  LateSocket.prototype.send = function (data) {
    if (this.readyState !== 1) return;
    var u8 = data instanceof ArrayBuffer ? new Uint8Array(data)
      : new Uint8Array(data.buffer, data.byteOffset || 0, data.byteLength);
    if (u8[0] === 0 && this._holdUntil && Date.now() < this._holdUntil && this._framesPending()) {
      // Play right after connecting on a public server: a moment more for the frames (up to 4.5 s)
      var self = this, again = new Uint8Array(u8);
      setTimeout(function () { self.send(again); }, 100);
      return;
    }
    if (u8[0] === 0) multibox.onSpawn(this, u8); // Play: cell 1 (cell 2 spawns with Tab)
    var box = this.boxes[this.active];
    if (u8[0] === 16 && box && u8.length >= 13) box.lastMouse = new Uint8Array(u8.subarray(0, 13));
    this._sendTo(box, u8);
  };
  LateSocket.prototype.close = function (c, r) {
    this.readyState = 2;
    this._closeBox(1);
    if (state.socket === this) fullmap.stop();
    try { this._ws.close(c, r); } catch (e) {}
  };
  LateSocket.prototype.addEventListener = function (t, fn) { (this._ls[t] = this._ls[t] || []).push(fn); };
  LateSocket.prototype.removeEventListener = function (t, fn) {
    var a = this._ls[t]; if (!a) return; var i = a.indexOf(fn); if (i >= 0) a.splice(i, 1);
  };
  LateSocket.prototype._fire = function (t, ev) {
    var h = this["on" + t];
    if (typeof h === "function") { try { h.call(this, ev); } catch (e) { console.error(e); } }
    var a = this._ls[t]; if (a) for (var i = 0; i < a.length; i++) { try { a[i].call(this, ev); } catch (e2) { console.error(e2); } }
  };

  // ---- multibox: a second cell on a second connection to the same server (and party).
  // Settings: "Multibox" on/off, the second cell's account (guest, Facebook or Google: it must
  // differ from the first cell's, the server only keeps one connection per account), and a key
  // to switch cells (Tab). The cell not being played is kept still (its own centre as target).
  // Play spawns cell 1; Tab spawns cell 2 (or a dead cell) and gives it the controls. When the
  // played cell dies and the other lives, play goes on with the other; the menu comes up only
  // when both are dead.
  var MB_KEY = "late2016_multibox";
  var multibox = api.multibox = (function () {
    var cfg = { on: false, account: "guest" };
    try { var s = JSON.parse(localStorage.getItem(MB_KEY) || "null"); if (s) { cfg.on = !!s.on; cfg.account = s.account || "guest"; } } catch (e) {}
    var spawnPacket = null, token2 = null, user2 = null, kicked2 = false, refused2 = null, indicator = null;

    function save() { try { localStorage.setItem(MB_KEY, JSON.stringify(cfg)); } catch (e) {} }
    // every mode: on public servers (FFA, Teams, Experimental) the second connection's map is
    // mirrored, and it joins in once its frame is found (see fitFrames, calibration below)
    function active() { return cfg.on; }
    function sock() { var s = state.socket; return s && s.readyState === 1 ? s : null; }
    function alive(box) { return !!(box && box.t.ownIds.length); }

    // the second cell's login token, from the provider's own session (asks to log in if needed)
    function getToken(interactive) {
      var p = cfg.account;
      if (p === "facebook") {
        if (!window.FB) return Promise.resolve(null);
        if (interactive) {
          // On a click, FB.login has to be called right away: after an async step (getLoginStatus)
          // Chrome no longer counts it as the click and blocks the popup without a word.
          var ar = FB.getAuthResponse && FB.getAuthResponse();
          if (ar && ar.accessToken) return Promise.resolve(ar.accessToken);
          return new Promise(function (res) {
            FB.login(function (r2) { res(r2 && r2.authResponse ? r2.authResponse.accessToken : null); }, { scope: "public_profile,email,user_friends", auth_type: "rerequest" });
          });
        }
        return new Promise(function (res) {
          FB.getLoginStatus(function (r) { res(r && r.status === "connected" ? r.authResponse.accessToken : null); });
        });
      }
      if (p === "google") {
        if (!auth2) return Promise.resolve(null);
        var signed = auth2.isSignedIn.get();
        var go = signed ? Promise.resolve(auth2.currentUser.get()) : interactive ? auth2.signIn() : Promise.resolve(null);
        return go.then(function (u) { return u ? u.reloadAuthResponse().then(function (a) { return a.id_token; }) : null; })
          .catch(function () { return null; });
      }
      return Promise.resolve(null);
    }

    function sendLogin2(box) {
      if (!token2 || kicked2 || refused2 || !box.t.ready || box.ws.readyState !== 1) return;
      box.ws.send(box.t.sendApp(Account.loginRequest(cfg.account, token2)));
      log("cell 2 login sent (" + cfg.account + ")");
    }

    // the second connection's account messages: login reply, pings, kicks
    function onApp2(box) {
      return function (payload) {
        Account.openEnvelope(payload, inflate).then(function (req) {
          if (!req || !req[1]) return;
          var type = req[1][0];
          if (type !== 30 && type !== 20) try { ui2016.fromServer(type, req, 2); } catch (e) { console.warn("[late2016] 2016 UI bridge (cell 2)", type, e); }
          if (type === 30 && req[30]) {
            var ping = pbDecode(req[30][0]);
            if (box.ws.readyState === 1) box.ws.send(box.t.sendApp(Account.pong(ping[1] ? ping[1][0] : 0)));
          } else if (type === 11) {
            var u = Account.parseLoginResponse(req);
            if (u) { u.boostsAt = u.timedAt = Date.now(); user2 = u; log("cell 2 logged in as", u.name); updateIndicator(); renderPanel2(); }
          } else if (accountUpdate(user2, type, req)) {
            renderPanel2();
          } else if (type === 20) {
            var d = req[20] ? pbDecode(req[20][0]) : {};
            var why = d[1] ? d[1][0] : 0;
            if (why === 3) { kicked2 = true; console.warn("[late2016] cell 2: that account logged in elsewhere; cell 2 plays as a guest"); }
            else if (LOGIN_REFUSED[why]) {
              // the server closes the connection after this: reconnect as a guest, don't retry the login
              refused2 = LOGIN_REFUSED[why];
              console.warn("[late2016] cell 2: " + cfg.account + " login refused by the server (" + refused2 + "); cell 2 plays as a guest");
            }
            updateIndicator();
          }
        }).catch(function () {});
      };
    }

    function attach(s) {
      if (!active() || s.boxes[1] || s.readyState !== 1) return;
      var box = s._box(1, null, function (t, res) {
        if (t.calibrate) t.fromCore(new Uint8Array([1])).toServer.forEach(function (p) { res.toServer.push(p); });
        if (token2 && !kicked2 && !refused2) { res.toServer.push(t.sendApp(Account.loginRequest(cfg.account, token2))); log("cell 2 login sent (" + cfg.account + ")"); }
      });
      box.t.onApp = onApp2(box);
      s._startMerge();
      box.ws.onopen = function () {
        Translator.handshake().forEach(function (p) { box.ws.send(p); });
      };
      box.ws.onclose = function () {
        if (s.boxes[1] !== box) return;
        s._closeBox(1); // its cells leave the screen, cell 1 gets the controls
        log("cell 2 connection closed");
        // dropped while multibox is on: try again in a moment
        setTimeout(function () { if (state.socket === s) attach(s); }, 3000);
      };
      if (cfg.account !== "guest" && !token2) getToken(false).then(function (tk) { token2 = tk; sendLogin2(box); });
      updateIndicator();
    }

    // Play (menu): remember the nick for Tab; with both cells dead, Play is always cell 1
    function onSpawn(s, u8) {
      spawnPacket = new Uint8Array(u8);
      if (s.active !== 0 && s.boxes[0] && !alive(s.boxes[0]) && !alive(s.boxes[1])) s.switchTo(0);
    }

    // the played cell died, the other lives: play on with the other one
    function onDeath(s, idx) {
      var other = s.boxes[1 - idx];
      if (!active() || !alive(other)) return false;
      s.switchTo(1 - idx);
      return true;
    }

    // Tab: control the other cell; a dead one spawns now (cell 2 only ever spawns here)
    function swap() {
      var s = sock(); if (!s || !active()) return;
      var other = s.boxes[1 - s.active];
      if (!other) return;
      if (other.cal) { log("multibox: cell 2 is still finding its frame"); return; }
      if (!alive(other)) {
        if (!spawnPacket || !alive(s.boxes[s.active])) return; // nothing to play with yet
        s._sendTo(other, spawnPacket);
      }
      s.switchTo(other.idx);
    }

    function onSwitch() { updateIndicator(); }

    // The second cell's account, in a column of its own left of the first's (2016 look): profile,
    // coins, XP, Free Coins, its skin (Skins opens the list to equip one) and boosts. Only while
    // multibox is on with a logged-in second account.
    var panel2 = null, PANEL2_WIDTH = 1108; // measured: the 2016 menu plus this column, 7 px apart like the 2016 panels
    function send2(payload) {
      var s = state.socket, b = s && s.boxes && s.boxes[1];
      if (!b || !b.ws || b.ws.readyState !== 1 || !b.t.ready) return false;
      b.ws.send(b.t.sendApp(payload));
      return true;
    }
    function who2() { return user2 && !kicked2 ? { u: user2, send: send2, after: renderPanel2, label: user2.name || "cell 2" } : null; }
    // the 2016 shop for the second account: the same button of the first account's panel, with the
    // UI switched to the second account until the shop closes (the shim's menu if the 2016 UI can't)
    ui2016.link2.send = send2;
    ui2016.link2.user = function () { return user2; };
    var shopOpen = false, switchBack = null;
    window.__lateShop = function (open) {
      shopOpen = open;
      if (open) { clearTimeout(switchBack); return; }
      if (ui2016.target() === 2) ui2016.useAccount(1, null, function () { if (acct.user) showProfile(acct.user); menu.update(); });
    };
    function shop2(button, w, fallback) {
      var $ = window.jQuery;
      var ready = $ && ui2016.hasLogin(2) && ui2016.hasLogin(1) && ui2016Active() && $(button).length;
      if (!ready) { fallback(w); return; }
      ui2016.useAccount(2, cfg.account, function () { $(button).first().trigger("click"); });
      // the UI didn't take it or the shop didn't open: back to the first account
      clearTimeout(switchBack);
      switchBack = setTimeout(function () { if (!shopOpen && ui2016.target() === 2) window.__lateShop(false); }, 8000);
    }
    function buildPanel2() {
      var left = document.getElementById("leftPanel");
      if (!left || panel2) return;
      panel2 = document.createElement("div");
      panel2.id = "leftPanel2";
      // no "disable-mouse": the 2016 UI only lifts it from its own panels, after their animation.
      // Own classes only: the 2016 UI and the shim fill .agario-profile-name, .agario-wallet-label,
      // .shop-left-container… with the first account's data wherever they are. The look is the
      // 2016 profile and shop panels' (css/master.css), copied under the column's own classes.
      panel2.className = "side-container";
      var plus = function (cls) { return '<div class="late2-plus ' + cls + '"><span>+</span></div>'; };
      panel2.innerHTML =
        '<div class="agario-panel agario-side-panel"><div class="clearfix" style="margin-bottom:16px">' +
        '<img class="late2-pic" src="mc/img/profilepic_guest.png"/>' +
        '<div class="late2-namebox"><div class="late2-wallet">' +
        '<span class="late2-coins">0</span><img src="mc/img/currency_icon.png"/></div>' +
        '<div class="late2-name">Cell 2</div></div></div>' +
        '<div style="position:relative;margin-bottom:-15px" class="clearfix"><div class="late2-exp progress">' +
        '<span class="late2-xp">0/0</span><div class="progress-bar progress-bar-striped late2-bar" style="width:0%"></div></div>' +
        '<div class="late2-level">1</div></div></div>' +
        '<div class="agario-panel agario-side-panel"><button type="button" class="btn btn-primary btn-success btn-freecoins late2-free" style="line-height:24px">Free Coins</button><br clear="both"/></div>' +
        '<div class="agario-panel agario-side-panel">' +
        '<button type="button" class="btn btn-primary btn-shop late2-shop" style="line-height:24px;margin-bottom:15px">Shop</button><br clear="both"/>' +
        '<div class="late2-left"><div class="late2-skin">' + plus("late2-plus-big") +
        '<span class="late2-skinlabel">Skins</span></div></div>' +
        '<div class="late2-vline"></div>' +
        '<div class="late2-right">' +
        '<div class="late2-power late2-xpboost">' + plus("") + '<span class="late2-count"></span><img src="mc/img/xpboost_3x_shop.png"/><span class="late2-timer"></span></div>' +
        '<div class="late2-power late2-massboost">' + plus("") + '<span class="late2-count"></span><img src="mc/img/massboost_3x_shop.png"/><span class="late2-timer"></span></div>' +
        '</div></div>';
      left.parentNode.insertBefore(panel2, left);
      var pic = panel2.querySelector(".late2-pic");
      pic.addEventListener("error", function () { if (pic.getAttribute("src") !== "mc/img/profilepic_guest.png") pic.src = "mc/img/profilepic_guest.png"; });
      var on = function (sel, fn) { panel2.querySelector(sel).addEventListener("click", function (e) { e.preventDefault(); e.stopPropagation(); var w = who2(); if (w) fn(w); }); };
      on(".late2-free", function (w) { menu.claimFreeCoins(w); });
      on(".late2-shop", function (w) { shop2("#openShopBtn", w, menu.openSkins); });
      on(".late2-skin", function (w) { shop2("#skinButton", w, menu.openSkins); });
      on(".late2-xpboost", function (w) { shop2("#boostButton", w, menu.openBoosts); });
      on(".late2-massboost", function (w) { shop2("#massButton", w, menu.openBoosts); });
      on(".late2-pic", function (w) { menu.openStats(w); });
      on(".late2-name", function (w) { menu.openStats(w); });
      var css = document.createElement("style");
      var shadow = "text-shadow:0 0 3px #000,-1px 0 0 #000,1px 0 0 #000,0 1px 0 #000,0 -1px 0 #000,-1px -1px 0 #000,1px 1px 0 #000,-1px 1px 0 #000,1px -1px 0 #000;font-family:Ubuntu,sans-serif;color:#fff";
      // the column sits right next to the first account's (same gap as between the 2016 panels)
      // and the whole menu stays centred: #helloContainer is centred on its width
      css.textContent = "#leftPanel2{display:none;width:220px;margin-left:0;cursor:default}" +
        "html.late-two #leftPanel2{display:inline-block}" +
        "html.late-two #leftPanel{margin-left:-19px}" +
        "html.late-two #helloContainer{width:" + PANEL2_WIDTH + "px}" +
        "#leftPanel2 .btn[disabled]{opacity:.75}" +
        "#leftPanel2 .late2-pic{cursor:pointer;float:left;display:block;width:64px;height:64px;border-radius:5px;border:2px solid #CCC;margin-right:6px;object-fit:cover}" +
        "#leftPanel2 .late2-namebox{float:left;display:table;width:120px;height:64px;position:relative}" +
        "#leftPanel2 .late2-name{cursor:pointer;vertical-align:middle;margin-top:10px;text-align:center;font-weight:700;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}" +
        "#leftPanel2 .late2-wallet{width:100%;border:1px solid #4db800;height:32px;border-radius:6px;position:relative}" +
        "#leftPanel2 .late2-wallet img{position:absolute;right:8px;top:6px}" +
        "#leftPanel2 .late2-coins{position:absolute;left:0;text-align:right;font-weight:700;line-height:32px;width:84px;height:30px;font-size:13px}" +
        "#leftPanel2 .late2-exp{height:30px;position:relative;border:2px solid #01612B;margin:0}" +
        "#leftPanel2 .late2-exp .progress-bar{background-color:#383;border-radius:0 4px 4px 0;transition:none}" +
        "#leftPanel2 .late2-xp{position:absolute;top:0;bottom:0;left:0;right:0;text-align:center;line-height:26px;font-size:12pt;opacity:.75;white-space:nowrap;z-index:1;cursor:default;" + shadow + "}" +
        "#leftPanel2 .late2-level{position:absolute;top:-13px;right:-16px;width:50px;height:50px;background:url(img/star.png) center/cover;transform:rotate(10deg);text-align:center;line-height:55px;font-size:12pt;cursor:default;" + shadow + "}" +
        "#leftPanel2 .late2-left{display:inline-block;vertical-align:top;position:relative;width:96px}" +
        "#leftPanel2 .late2-skin{position:relative;cursor:pointer;width:96px;height:96px;border-radius:50%;border:3px solid #838383;background:#eee center/cover;box-sizing:border-box}" +
        "#leftPanel2 .late2-skin.empty{border:1px solid #666}" +
        "#leftPanel2 .late2-skinlabel{position:absolute;left:0;right:0;top:36px;text-align:center;font-size:14px;" + shadow + "}" +
        "#leftPanel2 .late2-skin:not(.empty) .late2-skinlabel,#leftPanel2 .late2-skin:not(.empty) .late2-plus{display:none}" +
        "#leftPanel2 .late2-vline{display:inline-block;border-left:1px solid #eee;width:1px;min-height:115px;margin-left:6px}" +
        "#leftPanel2 .late2-right{display:inline-block;vertical-align:top;margin-left:3px}" +
        "#leftPanel2 .late2-power{position:relative;cursor:pointer;padding:4px;max-width:80px;text-align:center}" +
        "#leftPanel2 .late2-power img{vertical-align:top;width:60px;display:block;margin:auto}" +
        "#leftPanel2 .late2-timer{color:red;font-weight:700;display:inline-block;text-align:center;font-size:12px;min-height:12px;width:80px}" +
        "#leftPanel2 .late2-plus{position:absolute;top:0;left:5px;width:24px;height:24px;border-radius:50%;border:2px solid #55b300;background:#69dd00;z-index:1;text-align:center;box-sizing:border-box}" +
        "#leftPanel2 .late2-plus span{color:#fff;font-size:20px;line-height:19px;font-weight:700}" +
        "#leftPanel2 .late2-plus-big{top:66px;left:0;width:32px;height:32px}" +
        "#leftPanel2 .late2-plus-big span{font-size:23px;line-height:27px}" +
        "#leftPanel2 .late2-count{position:absolute;top:0;left:5px;min-width:24px;height:24px;padding:0 4px;border-radius:12px;border:2px solid #fff;background:#d9140d;z-index:2;color:#fff;font-size:12px;font-weight:700;line-height:20px;text-align:center;box-sizing:border-box}" +
        "#leftPanel2 .late2-count:empty{display:none}";
      document.head.appendChild(css);
    }
    function coins(n) { return String(n || 0).replace(/\B(?=(\d{3})+(?!\d))/g, " "); }
    function renderPanel2() {
      buildPanel2();
      var w = who2(), show = !!(active() && w);
      document.documentElement.classList.toggle("late-two", show);
      if (!show || !panel2) return;
      var u = w.u, q = function (s) { return panel2.querySelector(s); };
      q(".late2-name").textContent = u.name || "Cell 2";
      var pic = q(".late2-pic"), want = u.avatar || "mc/img/profilepic_guest.png";
      if (pic.getAttribute("data-want") !== want) { pic.setAttribute("data-want", want); pic.src = want; }
      q(".late2-coins").textContent = coins(u.wallet.coin);
      var need = xpNeeded(u.level) || Math.max(u.xp, 1);
      q(".late2-level").textContent = u.level;
      q(".late2-xp").textContent = u.xp + "/" + need + " XP";
      q(".late2-bar").style.width = Math.min(88, 88 * u.xp / need).toFixed(2) + "%";
      var fc = menu.left(u.timed.hourlyBonus || 0, u.timedAt || Date.now()), free = q(".late2-free");
      free.disabled = fc > 0;
      free.textContent = fc > 0 ? "Free coins in " + menu.fmt(fc) : "Free Coins";
      var sk = q(".late2-skin"), has = !!(u.skin && u.skin !== "skin_empty"), img = has && menu.skinImg(u.skin), e = has && skins.book.byProduct[u.skin];
      sk.classList.toggle("empty", !has);
      sk.style.backgroundImage = img ? "url(\"" + img + "\")" : "none";
      sk.style.backgroundColor = has ? (img ? "transparent" : menu.hex(e && e.color)) : "#eee";
      menu.syncBoosts(u);
      ["xp", "mass"].forEach(function (kind) {
        var el = q(".late2-" + kind + "boost"), active = u.boosts.filter(function (b) { return b.productId.indexOf(kind + "_boost") === 0; })[0];
        var owned = 0;
        for (var k in u.wallet) if (k.indexOf(kind + "_boost") === 0 && u.wallet[k] > 0) owned += u.wallet[k];
        el.querySelector(".late2-timer").textContent = active ? menu.fmt(active.seconds) : "";
        el.querySelector(".late2-count").textContent = owned ? String(owned) : "";
        el.querySelector(".late2-plus").style.display = owned ? "none" : "";
      });
    }
    setInterval(function () { if (user2) renderPanel2(); }, 1000);
    document.addEventListener("DOMContentLoaded", renderPanel2);

    // the cell nobody controls keeps heading for the last point the mouse gave it (resent now and
    // then, in case the server only keeps a target for a while)
    setInterval(function () {
      var s = sock(); if (!s || !active()) return;
      for (var i = 0; i < 2; i++) {
        var box = s.boxes[i];
        if (!box || i === s.active || !alive(box) || !box.lastMouse) continue;
        s._sendTo(box, box.lastMouse);
      }
    }, 500);

    function updateIndicator() {
      if (!indicator) return;
      var s = state.socket;
      var a = (s && s.active) || 0;
      var who = a === 1 ? (user2 && !kicked2 ? user2.name : "guest") : (acct.user && !acct.kicked ? acct.user.name : "guest");
      indicator.style.display = active() ? "" : "none";
      indicator.textContent = "Cell " + (a + 1) + "/2 · " + who;
      var st = document.getElementById("lateMultiboxStatus");
      if (st) st.textContent = cfg.account === "guest" ? "" : refused2 ? "refused by agar.io: " + refused2 : kicked2 ? "logged in elsewhere" :
        user2 ? "✓ " + user2.name : token2 ? "logging in…" : "not logged in";
    }
    document.addEventListener("DOMContentLoaded", function () {
      indicator = document.createElement("div");
      indicator.style.cssText = "position:fixed;left:6px;top:20px;z-index:2147483000;pointer-events:none;" +
        "font:bold 12px Ubuntu,Arial,sans-serif;color:#fff;text-shadow:0 0 2px #000,0 0 2px #000;opacity:.85";
      document.body.appendChild(indicator);
      updateIndicator();
    });

    // force: log in again even with a token (the "Login" button)
    function set(on, account, interactive, force) {
      var changedAccount = account && account !== cfg.account;
      if (account) cfg.account = account;
      cfg.on = !!on;
      save();
      var s = state.socket;
      if (changedAccount || force) { token2 = null; kicked2 = false; refused2 = null; user2 = null; ui2016.logout2(); }
      if (cfg.account !== "guest" && !token2) {
        getToken(!!interactive).then(function (tk) {
          token2 = tk;
          if (!tk && interactive) alert("Cell 2 couldn't log in with " + cfg.account + " (window closed or blocked). It plays as a guest; press Login to try again.");
          var b = state.socket && state.socket.boxes[1];
          if (b) sendLogin2(b);
          updateIndicator();
        });
      }
      if (!s) { updateIndicator(); return; }
      if (active() && !s.boxes[1]) attach(s);
      else if (!active() && s.boxes[1]) s._closeBox(1);
      else if (changedAccount && s.boxes[1]) { s._closeBox(1); attach(s); } // a new connection logs in with the new account
      updateIndicator();
    }

    // respawn: the second cell comes back on the new connection once it's ready (true when done)
    function spawnSecond(s) {
      if (!active() || !spawnPacket) return true;
      var b = s.boxes[1];
      if (!b || !b.ws || b.ws.readyState !== 1 || !b.t.ready) return false;
      if (!alive(b)) s._sendTo(b, spawnPacket);
      return true;
    }
    return { cfg: cfg, active: active, attach: attach, spawnSecond: spawnSecond,
      spawnPacket: function () { return spawnPacket ? new Uint8Array(spawnPacket) : null; }, onSpawn: onSpawn, onDeath: onDeath, onSwitch: onSwitch, swap: swap, set: set,
      user2: function () { return user2; },
      // tests: the second account's column with made-up data (nothing is sent)
      testUser2: function (u) { user2 = u; renderPanel2(); } };
  })();

  // ---- full map (setting "Full map", parties only): 18 more connections, no account, spectate in
  // free roam, each parked over its own part of the map (3 columns x 6 rows of 4714 x 2357: a
  // spectator is sent about 5000 x 2900 of the 14142 x 14142 map; with 5 rows the parts were 2828
  // tall and a camera a little off left a strip uncovered). Each one hands the core the
  // cells in its part that our own connections aren't sent (outside their view rectangles), under
  // ids of their own: the whole map on one screen, like the two multibox views together. Zoom out
  // to see it (Unlimited zoom).
  var FM_KEY = "late2016_fullmap";
  var fullmap = api.fullmap = (function () {
    var cfg = { on: false };
    try { cfg.on = localStorage.getItem(FM_KEY) === "1"; } catch (e) {}
    var COLS = 3, ROWS = 6, SID0 = 0xF0000000;
    var specs = [], sock = null, nextSid = SID0, sweepTimer = null;

    function active() { return cfg.on; }
    // the map in our frame (normalized), from the first connection
    function mapRect(s) {
      var t = s && s.boxes[0] && s.boxes[0].t;
      return t ? t.normBorder() : null;
    }
    function tileRect(R, k) {
      var w = (R[2] - R[0]) / COLS, h = (R[3] - R[1]) / ROWS, c = k % COLS, r = Math.floor(k / COLS);
      return [R[0] + c * w, R[1] + r * h, R[0] + (c + 1) * w, R[1] + (r + 1) * h];
    }
    function inRect(v, x, y) { return x >= v[0] && x < v[2] && y >= v[1] && y < v[3]; }
    // The part of the map our own connections are sent cells for: the rectangle their cells take
    // up (not the view rectangle the server sends while playing: it's bigger, and the band in between
    // showed nothing, a dark ring), cut to that view rectangle when there is one (a stale cell far
    // off doesn't stretch it). Matching only cell by cell (3 units for food) missed on public
    // servers, where frames are a few units off: copies in other colours on top of ours, squashed
    // by the jelly physics. See mainSees.
    var ownRects = null, ownKey = "";
    function coverage() {
      var key = sock ? sock.boxes.map(function (b) { return b && !b.cal ? b.world.tick : -1; }).join(",") : "";
      if (ownRects && key === ownKey) return ownRects;
      var out = [], now = Date.now();
      if (sock) sock.boxes.forEach(function (b) {
        if (!b || b.cal) return;
        var cs = b.world.cells, x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity, n = 0;
        for (var id in cs) {
          var c = cs[id];
          if (c.x < x0) x0 = c.x; if (c.x > x1) x1 = c.x;
          if (c.y < y0) y0 = c.y; if (c.y > y1) y1 = c.y;
          n++;
        }
        if (n < 3) return;
        // cut to what the server sends it now: the view rectangle while playing; spectating (dead, or
        // before Play), around its camera (a spectator is sent about 5000 x 2900). Without that, cells
        // it still holds from where it looked before stretched the area: spectators' cells hidden
        // where we see nothing, coming and going
        var v = b.t.view, c = b.t.cam;
        if (v && now - (b.t.viewAt || 0) < 1500) { x0 = Math.max(x0, v[0]); y0 = Math.max(y0, v[1]); x1 = Math.min(x1, v[2]); y1 = Math.min(y1, v[3]); }
        else if (c && now - (b.t.camAt || 0) < 1500) { x0 = Math.max(x0, c[0] - 2500); y0 = Math.max(y0, c[1] - 1450); x1 = Math.min(x1, c[0] + 2500); y1 = Math.min(y1, c[1] + 1450); }
        if (x1 > x0 && y1 > y0) out.push([x0, y0, x1, y1]);
      });
      ownRects = out; ownKey = key;
      return out;
    }
    // our connections' cells on a grid (rebuilt when they update), to find one near a point
    var GRID = 200, ownGrid = null, ownGridKey = "";
    function gridOfOwn() {
      var key = sock ? sock.boxes.map(function (b) { return b && !b.cal ? b.world.tick : -1; }).join(",") : "";
      if (ownGrid && key === ownGridKey) return ownGrid;
      var g = new Map();
      if (sock) sock.boxes.forEach(function (b) {
        if (!b || b.cal) return;
        for (var id in b.world.cells) {
          var c = b.world.cells[id], k = Math.floor(c.x / GRID) * 100000 + Math.floor(c.y / GRID);
          var l = g.get(k); if (!l) g.set(k, l = []);
          l.push(c);
        }
      });
      ownGrid = g; ownGridKey = key;
      return g;
    }
    // Does one of our connections show this cell already? Well inside its area (more than DEEP from
    // the edge of the rectangle its cells take up): yes, whatever it is (no copies over ours). Near
    // the edge, the area moves every tick: hiding by area there made cells blink, so there it's yes
    // only when one of our connections has this cell (same size, close by: frames on public
    // servers are a few units off, a moving cell a tick ahead).
    var DEEP = 150;
    function mainSees(x, y, size) {
      var R = coverage(), i;
      for (i = 0; i < R.length; i++) {
        var r = R[i];
        if (x >= r[0] + DEEP && x <= r[2] - DEEP && y >= r[1] + DEEP && y <= r[3] - DEEP) return true;
      }
      var g = gridOfOwn(), tol = 40 + size * 0.5, ds = Math.max(3, size * 0.15), n = Math.ceil(tol / GRID);
      var gx = Math.floor(x / GRID), gy = Math.floor(y / GRID);
      for (var a = gx - n; a <= gx + n; a++) for (var b = gy - n; b <= gy + n; b++) {
        var l = g.get(a * 100000 + b); if (!l) continue;
        for (i = 0; i < l.length; i++) {
          var c = l[i];
          if (Math.abs(c.x - x) <= tol && Math.abs(c.y - y) <= tol && Math.abs(c.size - size) <= ds) return true;
        }
      }
      return false;
    }
    // mainSees, held for at least HOLD ms once it changes for a cell: at the edge of our area the
    // answer can go back and forth from one update to the next, and the cell blinked
    var HOLD = 300;
    function seenByUs(sp, sid, c, now) {
      var v = mainSees(c.x, c.y, c.size), held = sp.held || (sp.held = {}), h = held[sid];
      if (!h) { held[sid] = { v: v, at: now }; return v; }
      if (v !== h.v) { if (now - h.at < HOLD) return h.v; h.v = v; h.at = now; }
      return v;
    }
    // a cell for the core (2016 op 16 record): full the first time, position/size after
    function record(w, sid, c, full) {
      var fl = (c.flags || 0) | (full ? 0x02 | (c.skin && c.skin.length ? 0x04 : 0) | (c.name && c.name.length ? 0x08 : 0) : 0);
      w.u32(sid).u32(c.x | 0).u32(c.y | 0).u8(c.size & 255).u8((c.size >> 8) & 255).u8(fl);
      if (full) {
        w.bytes(c.rgb || [128, 128, 128]);
        if (fl & 0x04) w.bytes(c.skin).u8(0);
        if (fl & 0x08) w.bytes(c.name).u8(0);
      }
    }
    // Only what the core can show: the part of the map on screen (from the frame's transform, see
    // api.coreView) and half a screen around it. The core draws every cell it has, on screen or not:
    // with the whole map handed over it filled ~2500 shapes a frame at normal zoom.
    function inCoreView(x, y, size) {
      var v = api.coreView;
      if (!v || !v.at || performance.now() - v.at > 1000) return true;
      var mw = (v[2] - v[0]) * 0.5 + size, mh = (v[3] - v[1]) * 0.5 + size;
      return x >= v[0] - mw && x <= v[2] + mw && y >= v[1] - mh && y <= v[3] + mh;
    }
    // what spectator sp hands the core for these of its cells (ids), and the ones it lost (gone);
    // sweep: only cells that come or go (the moving ones are already sent with their updates)
    function push(sp, ids, gone, sweep) {
      if (!sock || sock.readyState !== 1 || state.socket !== sock) return;
      var R = mapRect(sock); if (!R) return;
      var tile = tileRect(R, sp.k), w = new Writer().u8(16).u8(0).u8(0), out = [], any = false, now = performance.now();
      (gone || []).forEach(function (id) {
        var sid = sp.sids[id];
        if (sid !== undefined && sp.shown[sid]) { out.push(sid); delete sp.shown[sid]; }
        if (sid !== undefined && sp.held) delete sp.held[sid];
        delete sp.sids[id];
      });
      ids.forEach(function (id) {
        var c = sp.w.cells[id]; if (!c) return;
        var sid = sp.sids[id];
        if (sid === undefined) sid = sp.sids[id] = (nextSid++ >>> 0);
        var want = inRect(tile, c.x, c.y) && inCoreView(c.x, c.y, c.size) && !seenByUs(sp, sid, c, now);
        if (want) { if (sweep && sp.shown[sid]) return; record(w, sid, c, !sp.shown[sid]); sp.shown[sid] = 1; any = true; }
        else if (sp.shown[sid]) { out.push(sid); delete sp.shown[sid]; }
      });
      if (!any && !out.length) return;
      w.u32(0).u8(out.length & 255).u8(out.length >> 8);
      out.forEach(function (sid) { w.u32(sid); });
      sock._toCoreRaw(w.out());
    }
    function removeAll(sp) {
      var out = Object.keys(sp.shown).map(Number);
      sp.shown = {};
      if (!out.length || !sock || sock.readyState !== 1 || state.socket !== sock) return;
      var w = new Writer().u8(16).u8(0).u8(0).u32(0).u8(out.length & 255).u8(out.length >> 8);
      out.forEach(function (sid) { w.u32(sid); });
      sock._toCoreRaw(w.out());
    }
    function send(sp, u8) {
      if (!sp.ws || sp.ws.readyState !== 1) return;
      var out = sp.t.fromCore(u8);
      for (var i = 0; i < out.toServer.length; i++) sp.ws.send(out.toServer[i]);
    }
    function mouseTo(x, y) {
      var a = new Uint8Array(13), dv = new DataView(a.buffer);
      a[0] = 16; dv.setInt32(1, Math.round(x), true); dv.setInt32(5, Math.round(y), true);
      return a;
    }
    function open(k, s) {
      if (!active() || sock !== s || state.socket !== s || s.readyState !== 1) return;
      var ep = state.endpoint, t = new Translator(ep), w = new World();
      var sp = { k: k, t: t, w: w, ws: null, sids: {}, shown: {}, timer: null, cal: null };
      t.normalize = true;
      t.colorFor = sharedColor;
      if (state.mode !== ":party") { t.calibrate = true; sp.cal = new World(); } // mirrored: frame first
      t.onCell = onCell; // their skins get registered too
      t.onApp = function (payload) { // account pings: answered, or the server drops the connection
        Account.openEnvelope(payload, inflate).then(function (req) {
          if (req && req[1] && req[1][0] === 30 && req[30]) {
            var ping = pbDecode(req[30][0]);
            if (sp.ws && sp.ws.readyState === 1) sp.ws.send(t.sendApp(Account.pong(ping[1] ? ping[1][0] : 0)));
          }
        }).catch(function () {});
      };
      // free roam (the 2016 Q), then park over its part of the map (the mouse in the common frame:
      // the translator turns it into this connection's)
      function park() {
        setTimeout(function () { send(sp, new Uint8Array([18])); }, 1000);
        sp.timer = setInterval(function () {
          var R = mapRect(sock); if (!R) return;
          var tr = tileRect(R, k);
          send(sp, mouseTo((tr[0] + tr[2]) / 2, (tr[1] + tr[3]) / 2));
        }, 250);
      }
      // spectate (the top player, like the others: that's where frames are found), then park
      t.onReady = function () {
        setTimeout(function () { send(sp, new Uint8Array([1])); }, 300);
        if (!sp.cal) park();
      };
      sp.calibrated = function (xf) {
        var w0 = sp.cal;
        if (!w0) return;
        sp.cal = null;
        t.setXf(xf);
        w0.snapshot([]).forEach(function (p) {
          xfPacket(p, xf);
          w.apply(p);
          if (p[0] === 16) { var up = cellUpdates(p); push(sp, up.cells.map(function (c) { return c.id; }), up.gone); }
        });
        park();
      };
      var ws = sp.ws = new RealWS("wss://" + ep + "?party_id=" + encodeURIComponent(state.partyToken));
      ws.binaryType = "arraybuffer";
      ws.onopen = function () { Translator.handshake().forEach(function (p) { ws.send(p); }); };
      ws.onmessage = function (e) {
        var out;
        try { out = t.fromServer(e.data); } catch (err) { return; }
        for (var i = 0; i < out.toServer.length; i++) ws.send(out.toServer[i]);
        for (var j = 0; j < out.toCore.length; j++) {
          var b = out.toCore[j];
          if (sp.cal) { sp.cal.apply(b); continue; } // its own frame: kept until it's found
          if (b[0] === 18) { removeAll(sp); sp.sids = {}; sp.held = {}; }
          if (b[0] === 17 && b.length >= 13) { var cv = new DataView(b.buffer, b.byteOffset); sp.cam = [cv.getFloat32(1, true), cv.getFloat32(5, true)]; }
          w.apply(b);
          if (b[0] === 16) {
            var up = cellUpdates(b);
            push(sp, up.cells.map(function (c) { return c.id; }), up.gone);
          }
        }
      };
      ws.onclose = function () {
        clearInterval(sp.timer);
        removeAll(sp);
        if (specs[k] === sp) specs[k] = null;
        setTimeout(function () { if (!specs[k]) open(k, s); }, 3000); // dropped: again in a moment
      };
      specs[k] = sp;
      log("full map: spectator", k + 1, "of", COLS * ROWS);
    }
    function start(s) {
      if (!active() || !s || s.readyState !== 1 || sock === s) return;
      stop();
      sock = s;
      for (var k = 0; k < COLS * ROWS; k++) (function (k) { setTimeout(function () { open(k, s); }, k * 150); })(k);
      // cells that don't move (food) aren't in updates: every 50 ms each spectator checks
      // all of its cells again (our views move over them)
      sweepTimer = setInterval(function () {
        specs.forEach(function (sp) { if (sp) push(sp, Object.keys(sp.w.cells).map(Number), null, true); });
      }, 50); // a cell that just came into our area: its spectator copy goes within 50 ms
    }
    function stop() {
      clearInterval(sweepTimer); sweepTimer = null;
      var old = specs; specs = [];
      old.forEach(function (sp) {
        if (!sp) return;
        clearInterval(sp.timer);
        removeAll(sp);
        sp.ws.onclose = sp.ws.onmessage = null;
        try { sp.ws.close(); } catch (e) {}
      });
      sock = null;
    }
    // the core was cleared (18): what the spectators had shown is gone
    function onCoreReset() { specs.forEach(function (sp) { if (sp) sp.shown = {}; }); }
    function set(on) {
      cfg.on = !!on;
      try { localStorage.setItem(FM_KEY, cfg.on ? "1" : "0"); } catch (e) {}
      if (active()) start(state.socket); else stop();
    }
    return { cfg: cfg, active: active, start: start, stop: stop, set: set, onCoreReset: onCoreReset,
      count: function () { return specs.filter(Boolean).length; }, COLS: COLS, ROWS: ROWS,
      pending: function () { return specs.filter(function (sp) { return sp && sp.cal; }); },
      framedWorlds: function () { return specs.filter(function (sp) { return sp && !sp.cal; }).map(function (sp) { return sp.w; }); },
      // tests / late_debug: what each spectator is sent and where it should be
      debug: function () {
        var R = mapRect(sock);
        return specs.map(function (sp) { return sp && { k: sp.k, cam: sp.cam, view: sp.t.view, viewAt: sp.t.viewAt, tile: R && tileRect(R, sp.k), cells: Object.keys(sp.w.cells).length, shown: Object.keys(sp.shown).length }; });
      } };
  })();

  // ---- frames on public servers: every 300 ms one connection still waiting for its frame (cell
  // 2, a spectator) is compared with those already in the common frame (cell 1 always: its frame
  // is the common one). They all spectate the top player at first, so they see the same food.
  // Afterwards a spectator still waiting finds it from any parked one it overlaps.
  function foodOf(worlds, max) {
    var out = [];
    worlds.forEach(function (w) {
      if (!w) return;
      for (var id in w.cells) { var c = w.cells[id]; if (c.size <= 40 && !(c.flags & 1)) out.push({ x: c.x, y: c.y, size: c.size }); }
    });
    if (out.length <= max) return out;
    var step = out.length / max, pick = [];
    for (var i = 0; i < max; i++) pick.push(out[Math.floor(i * step)]);
    return pick;
  }
  // A connection that can't find its frame because it doesn't see what ours see (Z on a public
  // server: it looks at the top player while our cells are elsewhere): free roam (Q), and its camera
  // sent to where our other cell is. The map's centre is the same in every frame, so only the
  // mirroring is unknown: each of the 8 is tried in turn (the camera goes there, food comes in, the
  // frame is found by fitFrames as usual, or the next one is tried).
  function send19(s, b) { s._sendTo(b, new Uint8Array([19])); }
  function seekFrame(s, b, scale) {
    var now = Date.now();
    if (!b.t.border || now - (b.calSince || now) < 2500) return;
    // where to look, in the common frame: our other cell, or the other connection's camera
    var P = null;
    s.boxes.forEach(function (o) {
      if (P || !o || o.cal) return;
      var own = o.own();
      if (own.length) P = o.world.center(own);
      if (!P && o.t.cam) P = { x: o.t.cam[0], y: o.t.cam[1] };
    });
    if (!P) return;
    var sk = b.seek;
    if (!sk) {
      sk = b.seek = { h: -1, since: 0, near: 0, wait: 0, tried: {} };
      s._sendTo(b, new Uint8Array([18])); // free roam
      log("frame: " + "searching for it in free roam");
    }
    var Bk = b.t.border, cx = (Bk[0] + Bk[2]) / 2, cy = (Bk[1] + Bk[3]) / 2;
    function hyp(h) {
      var m = XF_MATS[h], sc = scale(m[0]);
      return { a: m[0], b: m[1], c: m[2], d: m[3], sx: sc[0], sy: sc[1], tx: -sc[0] * (m[0] * cx + m[1] * cy), ty: -sc[1] * (m[2] * cx + m[3] * cy) };
    }
    var target = sk.h >= 0 ? xfInv(hyp(sk.h), P.x, P.y) : null;
    var cam = b.t.camRaw, close = !!(target && cam && Math.abs(cam[0] - target[0]) + Math.abs(cam[1] - target[1]) < 1200);
    if (close && !sk.near) sk.near = now;
    // next guess: the camera got there and 1.5 s of food didn't match, or it took far too long. The
    // camera crosses ~500 units a second: the nearest guess not tried yet comes next.
    if (sk.h < 0 || (sk.near && now - sk.near > 1500) || now - sk.since > sk.wait) {
      if (sk.h >= 0) sk.tried[sk.h] = 1;
      var best = -1, bestD = Infinity, from = cam || [cx, cy];
      for (var h = 0; h < XF_MATS.length; h++) {
        if (sk.tried[h]) continue;
        var q = xfInv(hyp(h), P.x, P.y), d = Math.abs(q[0] - from[0]) + Math.abs(q[1] - from[1]);
        if (d < bestD) { bestD = d; best = h; }
      }
      if (best < 0) { sk.tried = {}; best = 0; bestD = 14000; } // all tried: again
      sk.h = best; sk.since = now; sk.near = 0; sk.wait = 4000 + bestD / 0.35;
      target = xfInv(hyp(sk.h), P.x, P.y);
    }
    var a = new Uint8Array(13), dv = new DataView(a.buffer);
    a[0] = 16; dv.setInt32(1, Math.round(target[0]), true); dv.setInt32(5, Math.round(target[1]), true);
    s._sendTo(b, a); // no frame yet: the mouse goes out as it is (its own frame)
  }
  api.seekFrame = seekFrame;
  var calibTurn = 0;
  setInterval(function () {
    var s = state.socket;
    if (!s || s.readyState !== 1) return;
    // the common frame is the first box 0's: its border's size is the reference (kept for a restart)
    if (!s.refBorder && s.boxes[0] && !s.boxes[0].cal && s.boxes[0].t.border) s.refBorder = s.boxes[0].t.border.slice();
    var pend = [];
    s.boxes.forEach(function (b, i) { if (b && b.cal) pend.push({ w: b.cal, t: b.t, done: b.calibrated, name: "cell " + (i + 1), box: b }); });
    fullmap.pending().forEach(function (sp) { pend.push({ w: sp.cal, t: sp.t, done: sp.calibrated, name: "spectator " + (sp.k + 1) }); });
    if (!pend.length) return;
    var worlds = s.boxes.filter(function (b) { return b && !b.cal; }).map(function (b) { return b.world; });
    var known = foodOf(worlds.concat(fullmap.framedWorlds()), 700);
    var p = pend[calibTurn++ % pend.length], raw = foodOf([p.w], 350);
    // the map's size here over its size there, per axis of ours (a quarter turn swaps them)
    var B0 = s.refBorder, Bk = p.t.border;
    if (!B0 || !Bk) return;
    var W0 = B0[2] - B0[0], H0 = B0[3] - B0[1], Wk = Bk[2] - Bk[0], Hk = Bk[3] - Bk[1];
    var scale = function (a) { return a ? [W0 / Wk, H0 / Hk] : [W0 / Hk, H0 / Wk]; };
    var xf = known.length >= 20 && raw.length >= 20 ? fitFrames(known, raw, 20, scale) : null;
    if (!xf) { if (p.box) seekFrame(s, p.box, scale); return; }
    if (p.box && p.box.seek) { p.box.seek = null; send19(s, p.box); } // free roam off
    log("frame found for " + p.name + ": [" + [xf.a, xf.b, xf.c, xf.d].join(",") + "] x (" + xf.sx.toFixed(4) + ", " + xf.sy.toFixed(4) + ") + (" + xf.tx + ", " + xf.ty + "), " + xf.n + " food matched (next best " + xf.next + ")");
    p.done(xf);
  }, 300);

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
    if (typeof core.setColors === "function" && !core.setColors.__late) {
      var setColors = core.setColors;
      core.setColors = function (on) { api.coreColors = !!on; return setColors.apply(core, arguments); };
      core.setColors.__late = true;
    }
    core.connect = function (url) {
      state.coreUrl = url; // for respawn
      try { core.disableIntegrityChecks(true); } catch (e) {}
      ui2016.hookCore(core);
      return origConnect(url);
    };
    core.connect.__late = true;
    ui2016.hookCore(core);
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

  // ---- graphics: the quality menu has "Ultra" (the canvas at 2x, at least, scaled down by the
  // browser). It was the default in 0.6.0, but 4x the pixels per frame is too much for a 2D canvas
  // at high frame rates on big screens: back to Retina (the screen's own resolution) once.
  try {
    if (localStorage.getItem("late2016_quality") !== "2") {
      if (localStorage.getItem("late2016_quality") === "1" && localStorage.getItem("quality_setting") === "Ultra")
        localStorage.setItem("quality_setting", "Retina");
      localStorage.setItem("late2016_quality", "2");
    }
  } catch (e) {}

  // ---- frame rate: the core's main loop was on requestAnimationFrame (in step with the screen).
  // Uncapped (the default) or a cap (240, 500) runs it on a MessageChannel loop instead (no 4 ms
  // setTimeout floor; each frame is its own task, so input, network and the compositor still get in
  // between: ~1500 fps measured with the screen still at its full 240). The screen shows at most its
  // refresh rate; more frames only mean the one shown is newer. "Screen (vsync)" goes back to
  // requestAnimationFrame. Chosen in the settings (under the quality menu) or with ?late_fps=N.
  // A hidden tab always uses requestAnimationFrame. Only the core's loop: the 2016 UI keeps rAF.
  var FPS_KEY = "late2016_fps", UNCAPPED = 100000;
  var fps = api.fps = { cap: UNCAPPED, frames: 0, value: 0 }; // uncapped unless chosen otherwise
  (function () {
    try { var saved = localStorage.getItem(FPS_KEY); if (saved != null) fps.cap = +saved || 0; } catch (e) {}
    var m = /[?&]late_fps=(\d+)/.exec(location.search);
    if (m) fps.cap = +m[1];
    var rAF = window.requestAnimationFrame.bind(window), coreLoop = null, next = 0, pending = null;
    function isCoreLoop(cb) {
      if (cb === coreLoop) return true;
      if (coreLoop) return false;
      if (String(new Error().stack || "").indexOf("agario.core") < 0) return false;
      coreLoop = cb;
      return true;
    }
    // Back buffer: drawing on the visible canvas makes Chrome ship the frame to the GPU at the end of
    // every task (~0.7 ms a frame on a 2560x1440 canvas, more than the core's own 0.5 ms). The core
    // draws into a canvas that isn't on screen instead (every frame starts with a full clear, so
    // Chrome drops the frames nobody sees), and the latest one is copied to the visible canvas once
    // per screen refresh. Sizes follow the visible canvas (the 2016 UI sets them for the quality).
    var front = null, frontCtx = null, back = null;
    var getContext = HTMLCanvasElement.prototype.getContext;
    HTMLCanvasElement.prototype.getContext = function (type) {
      if (type === "2d" && this.id === "canvas" && !back && String(new Error().stack || "").indexOf("agario.core") >= 0) {
        front = this;
        frontCtx = getContext.call(front, "2d");
        back = document.createElement("canvas");
        syncBack();
        return ringHooks(getContext.apply(back, arguments));
      }
      return getContext.apply(this, arguments);
    };

    // Multibox: the cells being played get a pink border, drawn by the core itself. The core draws a
    // cell inside save()/restore() as two polygons: first the outer one in a darker colour (the
    // border), then the inner one in the cell's colour (and the skin, clipped to it). When the outer
    // polygon of one of the played cells is filled, it's filled pink and its outline thickened in
    // pink: whatever the core draws afterwards (bigger cells, viruses) stays on top, and it moves
    // with the cell in the same frame. A polygon is one of the played cells by its shape (see ringCell)
    // around the centre and size the core is drawing that cell with: the core keeps each of its own cells (vector
    // at world+588) as a struct with the position and size of this frame (f32 at +20, +24, +28) and
    // the cell id. The world and the id's offset are found once in the core's memory from the ids
    // it got in op 32 (its own-id list, world+576, holds exactly those). Off without multibox.
    var RING = "#ff4fb4", targets = null, fills = 0, npts = 0, matched = 0;
    // Map border (setting "Map border"): drawn by the core's own frame too, as soon as the core
    // has set up the map's transform (the translate right after its scale), so it moves with the
    // map and every cell is drawn over it.
    var mapBorder = api.mapBorder = { on: false }, afterScale = false, borderDone = false;
    try { mapBorder.on = localStorage.getItem("late2016_border") === "1"; } catch (e) {}
    function borderRect() {
      var s = state.socket, t = s && s.boxes[0] && s.boxes[0].t;
      if (!t || !t.border) return null;
      return t.normalize ? t.normBorder() : t.border;
    }
    var bx0, by0, bx1, by1;
    var heap = { W: 0, ID: -1, at: 0, tries: 0 };
    function ringHooks(ctx) {
      // lineTo (every point of every cell) only keeps the path's leftmost x while there are cells to
      // ring (one comparison); the other calls happen once per cell or once per frame.
      var sv = ctx.save, bp = ctx.beginPath, mt = ctx.moveTo, ar = ctx.arc, fl = ctx.fill, st = ctx.stroke, lt = ctx.lineTo;
      ctx.lineTo = function (x, y) { if (minX !== null && x < minX) minX = x; return lt.call(ctx, x, y); };
      var sc = ctx.scale, tr = ctx.translate, rs = ctx.restore, rc = ctx.rect;
      ctx.scale = function () { afterScale = true; return sc.apply(ctx, arguments); };
      ctx.translate = function () {
        var r = tr.apply(ctx, arguments);
        if (afterScale) {
          // the map's transform is set: what part of the map this frame shows (full map hands the
          // core only those cells), and the map border under everything
          afterScale = false;
          var m = ctx.getTransform(), cw = ctx.canvas.width, ch = ctx.canvas.height;
          if (m.a && m.d) { var v = coreView; v[0] = -m.e / m.a; v[1] = -m.f / m.d; v[2] = (cw - m.e) / m.a; v[3] = (ch - m.f) / m.d; coreView.at = performance.now(); }
          var R = mapBorder.on && !borderDone ? borderRect() : null;
          if (R) {
            borderDone = true;
            sv.call(ctx);
            bp.call(ctx);
            rc.call(ctx, R[0], R[1], R[2] - R[0], R[3] - R[1]);
            ctx.strokeStyle = RING;
            ctx.lineWidth = Math.max(25, 4 / (Math.abs(m.a) || 1));
            st.call(ctx);
            rs.call(ctx);
          }
        }
        return r;
      };
      ctx.save = function () { fills = 0; return sv.call(ctx); };
      ctx.beginPath = function () { mx0 = null; arcR = -1; minX = null; return bp.call(ctx); };
      // a cell's polygon starts on its edge: the first point is all that's needed
      ctx.moveTo = function (x, y) { if ((targets || api.ringProbe) && mx0 === null) { mx0 = x; my0 = y; minX = targets ? x : null; } return mt.call(ctx, x, y); };
      // zoomed out, the core draws cells as circles (outer r+5, inner r-5) instead of polygons
      ctx.arc = function (x, y, r) { if ((targets || api.ringProbe) && arcR < 0) { arcX = x; arcY = y; arcR = r; } return ar.apply(ctx, arguments); };
      ctx.fill = function () {
        // the first fill after a save() is a cell's border (its outer polygon or circle)
        // debugging: api.ringProbe(x, y, r, style) sees the border of every cell drawn (first point or circle)
        if (fills === 0 && api.ringProbe && (mx0 !== null || arcR >= 0)) { try { api.ringProbe(mx0 !== null ? mx0 : arcX, mx0 !== null ? my0 : arcY, mx0 !== null ? -1 : arcR, ctx.fillStyle); } catch (e) {} }
        if (fills++ === 0 && targets && (mx0 !== null || arcR >= 0)) {
          var c = ringCell();
          if (c) {
            matched++;
            ctx.fillStyle = RING; // restored by the cell's own restore()
            fl.apply(ctx, arguments);
            ctx.strokeStyle = RING;
            ctx.lineJoin = "round";
            ctx.lineWidth = Math.max(c.r * 0.06, 3 / (Math.abs(ctx.getTransform().a) || 1));
            st.call(ctx);
            return;
          }
        }
        return fl.apply(ctx, arguments);
      };
      return ctx;
    }
    var mx0 = null, my0 = 0, arcX = 0, arcY = 0, arcR = -1, minX = null;
    var coreView = api.coreView = [0, 0, 0, 0];
    // is this path (first point mx0/my0, or circle arcX/arcY/arcR) the border of a played cell, as
    // the core draws it this frame? Its first point is on the cell's edge (radius r + ~5 and the
    // shape's wobble), and its colour is the cell's own darkened (x0.9, the 2016 border): food or a
    // neighbour touching the cell has neither. With "No colors", the place only.
    // Is this path the border of a played cell, as the core draws it this frame? By its shape only
    // (the colour isn't the cell's with a skin, and ejected mass has the cell's colour): the core
    // starts a cell's outline at angle 0, on the right edge (measured: first point within ~5° of the
    // centre's height, ~r + 19 out at size 33), and the outline goes round to the left edge. Food or
    // ejected mass touching the right edge start there too, but never reach past the centre.
    // Zoomed out, circles: the same centre.
    function ringCell() {
      var list = targets.cells, F = targets.F;
      for (var i = 0; i < list.length; i++) {
        var t = list[i], p = t.p, x = F[(p + 20) >> 2], y = F[(p + 24) >> 2], cr = F[(p + 28) >> 2];
        if (!(cr > 0)) continue;
        if (arcR >= 0) {
          var tol = cr * 0.12 + 3;
          if (Math.abs(arcX - x) > tol || Math.abs(arcY - y) > tol || arcR < cr * 0.8 || arcR > cr * 1.3 + 25) continue;
          return { r: cr };
        }
        var dx = mx0 - x, dy = my0 - y;
        if (dx < cr * 0.8 || dx > cr * 1.3 + 25 || Math.abs(dy) > dx * 0.12 + 3) continue; // right edge
        if (minX === null || minX > x - dx * 0.5) continue;                                 // round to the left
        return { r: cr };
      }
      return null;
    }
    function ringTargets() {
      var s = state.socket, box = s && s.boxes && s.boxes[1] && s.boxes[s.active];
      if (!box) return null;
      var mine = {}, cells = null;
      box.own().forEach(function (id) { mine[id] = 1; });
      try { cells = coreCells(); } catch (e) { cells = null; }
      if (!cells) return null;
      cells = cells.filter(function (c) { return mine[c.id]; });
      return cells.length ? { cells: cells, F: f32() } : null;
    }
    function u32() { var M = window.Module; return M && M.HEAPU8 ? (M.__u32 && M.__u32.buffer === M.HEAPU8.buffer ? M.__u32 : (M.__u32 = new Uint32Array(M.HEAPU8.buffer))) : null; }
    function f32() { var M = window.Module; return M.__f32 && M.__f32.buffer === M.HEAPU8.buffer ? M.__f32 : (M.__f32 = new Float32Array(M.HEAPU8.buffer)); }
    function vec(U, at) { var b = U[at >> 2], e = U[(at + 4) >> 2]; return e >= b && e - b <= 4096 && !(b & 3) && !(e & 3) && e < U.length * 4 ? [b, e] : null; }
    // the core's world: the word pair (begin, end) at world+576 spans its own-id list
    // (two passes over the heap, ~30 ms, once: every run of words that are ids we sent in op 32,
    // then a (begin, end) pair that starts a run and ends inside it). Measured: world at 8, the id at
    // +12 of each cell.
    function findWorld(U, ever) {
      var runs = {}, n = U.length, any = false, i, k;
      for (i = 0; i < n; i++) {
        if (!ever[U[i]]) continue;
        var e = i + 1;
        while (e < n && ever[U[e]]) e++;
        runs[i * 4] = e * 4; any = true;
        i = e;
      }
      if (!any) return 0;
      for (k = 1; k < n; k++) {
        var B = U[k - 1], E = runs[B];
        if (E === undefined || U[k] <= B || U[k] > E || (U[k] - B) & 3) continue;
        var W = (k - 1) * 4 - 576;
        if (W >= 0 && vec(U, W + 588)) return W;
      }
      return 0;
    }
    // the core's own cells right now (what its camera follows): [{ id, p, x, y, r }], null if unknown
    function coreCells() {
      var s = state.socket, ever = s && s.ownEver, U = u32();
      if (!U || !ever || !Object.keys(ever).length) return null;
      var W = heap.W, own = W ? vec(U, W + 588) : null, ids = W ? vec(U, W + 576) : null;
      if (!own || !ids) {
        heap.W = 0;
        var now = Date.now();
        if (now - heap.at < 2000 || heap.tries >= 5) return null; // not found: look again in a while (a few times)
        heap.at = now; heap.tries++;
        W = heap.W = findWorld(U, ever);
        if (!W) return null;
        own = vec(U, W + 588);
        heap.tries = 0;
        log("multibox: core world at", W);
      }
      var F = f32(), out = [];
      for (var a = own[0]; a < own[1]; a += 4) {
        var p = U[a >> 2];
        if (!p || p & 3 || p >= U.length * 4) continue;
        if (heap.ID < 0) {
          for (var o = 0; o < 64; o += 4) if (ever[U[(p + o) >> 2]]) { heap.ID = o; break; }
          if (heap.ID < 0) continue;
        }
        out.push({ id: U[(p + heap.ID) >> 2], p: p, x: F[(p + 20) >> 2], y: F[(p + 24) >> 2], r: F[(p + 28) >> 2] });
      }
      return out;
    }
    api.coreCells = function () { try { return coreCells(); } catch (e) { return null; } };
    api.coreRemoveOwn = function (p) { // last resort for a ghost (see LateSocket): out of the camera's list
      var U = u32(), own = heap.W ? vec(U, heap.W + 588) : null;
      if (!own) return false;
      for (var a = own[0]; a < own[1]; a += 4) if (U[a >> 2] === p) {
        U[a >> 2] = U[(own[1] - 4) >> 2];
        U[(heap.W + 592) >> 2] = own[1] - 4;
        return true;
      }
      return false;
    };
    function syncBack() {
      if (back.width !== front.width) back.width = front.width;
      if (back.height !== front.height) back.height = front.height;
    }
    var dirty = false;
    function present() {
      if (!back || !dirty) return;
      dirty = false;
      if (back.width !== front.width || back.height !== front.height) return; // resized: next frame
      frontCtx.clearRect(0, 0, front.width, front.height);
      frontCtx.drawImage(back, 0, 0);
    }
    function frame(cb, t) {
      if (back) syncBack();
      fps.frames++;
      targets = back ? ringTargets() : null;
      afterScale = false; borderDone = false;
      matched = 0;
      try { cb(t); } finally { fps.rings = targets ? matched : 0; targets = null; } // rings: borders in this frame
      dirty = true;
    }
    (function presentLoop() { present(); rAF(presentLoop); })();

    var chan = new MessageChannel();
    chan.port1.onmessage = function () {
      var cb = pending;
      if (!cb) return;
      var now = performance.now();
      if (fps.cap < UNCAPPED && now < next) { chan.port2.postMessage(0); return; } // not due yet
      pending = null;
      if (fps.cap < UNCAPPED) next = Math.max(next + 1000 / fps.cap, now - 1000 / fps.cap);
      frame(cb, now);
    };
    window.requestAnimationFrame = function (cb) {
      if (typeof cb !== "function" || !isCoreLoop(cb)) return rAF(cb);
      // vsync: the frame is drawn and shown in the same refresh
      if (!fps.cap || document.hidden) return rAF(function (t) { frame(cb, t); present(); });
      pending = cb;
      chan.port2.postMessage(0);
      return 0;
    };
    fps.set = function (cap) {
      fps.cap = +cap || 0;
      try { localStorage.setItem(FPS_KEY, String(fps.cap)); } catch (e) {}
    };
  })();

  // ---- unlimited zoom out (option). The 2016 core multiplies its zoom by 0.9 per wheel notch and,
  // every frame, puts it back to 1 if it went below (the default view is as far out as it goes).
  // agario.core.js asks window.__lateZoomUnlimited (J table entry 56) before doing that.
  var ZOOM_KEY = "late2016_zoom";
  try { window.__lateZoomUnlimited = localStorage.getItem(ZOOM_KEY) === "1"; } catch (e) { window.__lateZoomUnlimited = false; }

  // ---- respawn: a new connection to the same server (and party), and the same nick again (the
  // 2016 UI sends it again on connect while in game; if it doesn't, it's sent here). With multibox,
  // the second cell comes back too if it was alive.
  function respawn() {
    var s = state.socket;
    // multibox with both connections: only the cell being played starts again
    if (s && multibox.active() && s.boxes[0] && s.boxes[1] && s.restartBox(s.active)) return true;
    if (!s || !state.coreUrl || !window.core || typeof window.core.connect !== "function") return false;
    var b0 = s.boxes[0], b1 = s.boxes[1];
    var nick = (b0 && b0.t.nick) || "", again2 = !!(b1 && b1.t.ownIds.length);
    log("respawn: reconnecting to", state.coreUrl, again2 ? "(both cells)" : "");
    window.core.connect(state.coreUrl);
    var t0 = Date.now(), nickSent = false, done2 = !again2;
    (function wait() {
      var ns = state.socket, now = Date.now();
      if (now - t0 > 8000) return;
      if (ns && ns !== s && ns.readyState === 1) {
        var n0 = ns.boxes[0];
        if (!nickSent && n0 && n0.t.ready && now - t0 > 1500 && !n0.t.ownIds.length) {
          nickSent = true;
          try { window.core.sendNick(nick); } catch (e) {}
        }
        if (!done2) done2 = multibox.spawnSecond(ns);
        if ((nickSent || (n0 && n0.t.ownIds.length)) && done2) return;
      }
      setTimeout(wait, 100);
    })();
    return true;
  }
  respawn.canRespawn = function () {
    var s = state.socket;
    return !!(s && state.coreUrl && s.boxes.some(function (b) { return b && b.t.ownIds.length; }));
  };
  api.respawn = respawn;

  // ---- keybinds: macro W (feed while held), double split (2 splits), quad split (4 splits)
  var KEYS_KEY = "late2016_keys";
  var keys = api.keys = { macro: "KeyE", double: "KeyR", quad: "KeyT", swap: "Tab", respawn: "KeyQ" };
  try { var savedKeys = JSON.parse(localStorage.getItem(KEYS_KEY) || "null"); if (savedKeys) for (var kk in keys) if (savedKeys[kk]) keys[kk] = savedKeys[kk]; } catch (e) {}
  var SPLIT_GAP = 40;  // ms between splits: one per server tick, so every split lands
  var FEED_GAP = 25;   // ms between ejects while the macro key is held
  (function () {
    var feedTimer = null, feedDelay = null, held = {};
    function playing() {
      var t = document.activeElement;
      if (t && /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName)) return false;
      return !!(window.core && window.MC && MC.isInGame && MC.isInGame());
    }
    // with multibox, every split of the macro goes to the cell that was played when it started
    // (through core.split() a Tab in between sent the rest to the other cell)
    function splits(n) {
      var s = state.socket, target = s && s.boxes && s.boxes[1] ? s.boxes[s.active] : null;
      for (var i = 0; i < n; i++) (function (i) {
        setTimeout(function () {
          try { if (target) s._sendTo(target, new Uint8Array([17])); else window.core.split(); } catch (e) {}
        }, i * SPLIT_GAP);
      })(i);
    }
    function stopFeed() {
      if (feedTimer) { clearInterval(feedTimer); feedTimer = null; }
      if (feedDelay) { clearTimeout(feedDelay); feedDelay = null; }
    }
    window.addEventListener("keydown", function (e) {
      if (e.code !== keys.macro && e.code !== keys.double && e.code !== keys.quad && e.code !== keys.swap && e.code !== keys.respawn) return;
      if (!playing()) return;
      if (e.code === keys.swap && !multibox.active()) return; // Tab stays Tab without multibox (or outside a party)
      if (e.code === keys.respawn && !respawn.canRespawn()) return; // no cell of ours: Q stays the core's (spectate)
      e.preventDefault(); e.stopImmediatePropagation();
      if (held[e.code]) return; // key repeat
      held[e.code] = true;
      if (e.code === keys.swap) { stopFeed(); multibox.swap(); return; }
      if (e.code === keys.respawn) { stopFeed(); respawn(); return; }
      if (e.code === keys.macro) {
        // feeds right away and every FEED_GAP ms while held
        try { window.core.eject(); } catch (err) {}
        stopFeed();
        feedTimer = setInterval(function () { try { window.core.eject(); } catch (err) {} }, FEED_GAP);
      } else splits(e.code === keys.double ? 2 : 4);
    }, true);
    window.addEventListener("keyup", function (e) {
      held[e.code] = false;
      if (e.code === keys.macro) stopFeed();
    }, true);
    window.addEventListener("blur", function () { held = {}; stopFeed(); });
  })();

  // settings: the zoom checkbox with the 2016 options, the keybinds under them
  document.addEventListener("DOMContentLoaded", function () {
    var opts = document.getElementById("options");
    if (!opts) return;
    var lab = document.createElement("label");
    lab.innerHTML = '<input type="checkbox" id="lateZoom"><span>Unlimited zoom</span>';
    opts.appendChild(lab);
    // map border, full map (parties)
    [["lateBorder", "Map border", function () { return api.mapBorder.on; }, function (v) { api.mapBorder.on = v; try { localStorage.setItem("late2016_border", v ? "1" : "0"); } catch (e) {} }],
     ["lateFullmap", "Full map", function () { return fullmap.cfg.on; }, function (v) { fullmap.set(v); }]].forEach(function (o) {
      var l = document.createElement("label");
      l.innerHTML = '<input type="checkbox" id="' + o[0] + '"><span>' + o[1] + "</span>";
      opts.appendChild(l);
      var c = l.querySelector("input");
      c.checked = !!o[2]();
      c.addEventListener("change", function () { o[3](c.checked); });
    });
    var cb = lab.querySelector("input");
    cb.checked = !!window.__lateZoomUnlimited;
    cb.addEventListener("change", function () {
      window.__lateZoomUnlimited = cb.checked;
      try { localStorage.setItem(ZOOM_KEY, cb.checked ? "1" : "0"); } catch (e) {}
    });

    var box = document.createElement("div");
    box.id = "late-keys";
    box.style.cssText = "width:100%;display:flex;flex-wrap:wrap;justify-content:center;gap:4px;margin-top:4px";
    var names = { macro: "Macro W", double: "Double split", quad: "Quad split", swap: "Switch cell", respawn: "Respawn" };
    function label(code) { return code ? code.replace(/^Key|^Digit/, "") : "none"; }
    Object.keys(names).forEach(function (k) {
      var b = document.createElement("button");
      b.type = "button"; b.className = "btn btn-default btn-xs"; b.style.cssText = "font-size:11px;padding:1px 5px";
      var show = function () { b.textContent = names[k] + ": " + label(keys[k]); };
      show();
      b.addEventListener("click", function () {
        b.textContent = names[k] + ": press a key…";
        var grab = function (e) {
          e.preventDefault(); e.stopImmediatePropagation();
          window.removeEventListener("keydown", grab, true);
          if (e.code !== "Escape") {
            for (var o in keys) if (o !== k && keys[o] === e.code) keys[o] = ""; // one action per key
            keys[k] = e.code;
            try { localStorage.setItem(KEYS_KEY, JSON.stringify(keys)); } catch (err) {}
          }
          [].forEach.call(box.querySelectorAll("button"), function (x) { x.__show && x.__show(); });
        };
        window.addEventListener("keydown", grab, true);
      });
      b.__show = show;
      box.appendChild(b);
    });
    opts.parentNode.insertBefore(box, opts.nextSibling);

    // multibox: on/off and the second cell's account
    var mb = document.createElement("div");
    mb.id = "late-multibox";
    mb.style.cssText = "width:100%;display:flex;flex-wrap:wrap;justify-content:center;align-items:center;gap:6px;margin-top:4px;font-size:12px";
    mb.innerHTML = '<label style="margin:0"><input type="checkbox" id="lateMultibox"> <span>Multibox</span></label>' +
      '<select id="lateMultiboxAccount" class="form-control input-sm" style="width:auto;height:24px;padding:0 4px;font-size:12px">' +
      '<option value="guest">Cell 2: guest</option><option value="facebook">Cell 2: Facebook</option><option value="google">Cell 2: Google</option></select>' +
      '<button type="button" id="lateMultiboxLogin" class="btn btn-primary btn-xs" style="font-size:11px;padding:1px 6px">Login</button>' +
      '<span id="lateMultiboxStatus" style="font-size:11px;color:#777"></span>';
    box.parentNode.insertBefore(mb, box.nextSibling);
    var mbOn = mb.querySelector("#lateMultibox"), mbAcc = mb.querySelector("#lateMultiboxAccount"), mbLogin = mb.querySelector("#lateMultiboxLogin");
    mbOn.checked = multibox.cfg.on; mbAcc.value = multibox.cfg.account;
    var showLogin = function () { mbLogin.style.display = mbAcc.value === "guest" ? "none" : ""; };
    showLogin();
    mbOn.addEventListener("change", function () { multibox.set(mbOn.checked, null, false); });
    var sameAsCell1 = function () {
      if (mbAcc.value !== "guest" && mbAcc.value === acct.provider) {
        alert("Cell 1 is already logged in with " + acct.provider + ". The server keeps one connection per account: pick the other one, or guest.");
        return true;
      }
      return false;
    };
    mbAcc.addEventListener("change", function () {
      if (sameAsCell1()) { mbAcc.value = multibox.cfg.account; showLogin(); return; }
      showLogin();
      multibox.set(mbOn.checked, mbAcc.value, true); // a user click: the login popup may open
    });
    mbLogin.addEventListener("click", function () {
      if (sameAsCell1()) return;
      multibox.set(mbOn.checked, mbAcc.value, true, true);
    });
  });

  // FPS choice in the settings, under the quality menu
  document.addEventListener("DOMContentLoaded", function () {
    var q = document.getElementById("quality");
    if (!q || !q.parentNode) return;
    var sel = document.createElement("select");
    sel.id = "late-fps-mode"; sel.className = "form-control"; sel.style.marginTop = "6px";
    [["0", "FPS: screen (vsync)"], ["240", "FPS: 240"], ["500", "FPS: 500"], [String(UNCAPPED), "FPS: uncapped"]].forEach(function (o) {
      var opt = document.createElement("option"); opt.value = o[0]; opt.textContent = o[1]; sel.appendChild(opt);
    });
    sel.value = String(fps.cap >= UNCAPPED ? UNCAPPED : fps.cap);
    if (sel.selectedIndex < 0) { var o = document.createElement("option"); o.value = String(fps.cap); o.textContent = "FPS: " + fps.cap; sel.appendChild(o); sel.value = o.value; }
    sel.addEventListener("change", function () { fps.set(sel.value); });
    q.parentNode.insertBefore(sel, q.nextSibling);
  });

  // ---- small FPS counter, top left: frames the core actually drew in the last second
  document.addEventListener("DOMContentLoaded", function () {
    var el = document.createElement("div");
    el.id = "late-fps";
    el.style.cssText = "position:fixed;left:6px;top:4px;z-index:2147483000;pointer-events:none;" +
      "font:bold 12px Ubuntu,Arial,sans-serif;color:#fff;text-shadow:0 0 2px #000,0 0 2px #000;opacity:.85";
    document.body.appendChild(el);
    var last = performance.now(), lastFrames = 0;
    setInterval(function () {
      var now = performance.now();
      fps.value = Math.round((fps.frames - lastFrames) * 1000 / (now - last));
      last = now; lastFrames = fps.frames;
      el.textContent = fps.value + " FPS · v" + CFG.version;
    }, 500);
  });

  loadSkinConfig(); // skins + XP table

  patchAjax(window.jQuery);
  var ajaxTimer = setInterval(function () { if (window.jQuery) { patchAjax(window.jQuery); clearInterval(ajaxTimer); } }, 20);
})(typeof self !== "undefined" ? self : this);
