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
        this.ownIds = [];
        res.toCore.push(new Uint8Array([18]));
        return;
      case 20: this.ownIds = []; res.toCore.push(new Uint8Array([20])); return;
      case 32:
        if (u8.length >= 5) this.ownIds.push(new DataView(u8.buffer, u8.byteOffset).getUint32(1, true));
        res.toCore.push(new Uint8Array(u8));
        return;
      case 17: case 50:
        res.toCore.push(new Uint8Array(u8));
        return;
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
      default:
        this._count(this.stats.dropIn, op);
    }
  };

  // Cell update. The 2016 core already skips the `ext` byte (flag 0x80) but
  // not the 4 extra bytes that follow the name when ext & 0x04.
  Translator.prototype._cells = function (u8) {
    var r = new Reader(u8, 1);
    var eat = r.u16();
    var needsRewrite = false, cellsStart = r.p + eat * 8;
    // scan first: most packets need no rewrite
    r.p = cellsStart;
    while (r.left() >= 4) {
      var id = r.u32(); if (!id) break;
      r.p += 10;
      var fl = r.u8(), ext = 0;
      if (fl & 0x80) ext = r.u8();
      if (fl & 0x02) r.p += 3;
      if (fl & 0x04) r.strBytes();
      if (fl & 0x08) r.strBytes();
      if (ext & 0x04) { needsRewrite = true; r.p += 4; }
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
      if (flags & 0x02) r.p += 3;
      if (flags & 0x04) r.strBytes();
      if (flags & 0x08) r.strBytes();
      if (ex & 0x04) {
        var cut = r.p;           // copy everything except the trailing 4 bytes
        w.bytes(u8.subarray(start, cut));
        // clear ext bit 0x04 in the written copy
        var extPos = w.a.length - (cut - start) + 4 + 10 + 1;
        w.a[extPos] &= ~0x04;
        r.p += 4;
      } else {
        w.bytes(u8.subarray(start, r.p));
      }
    }
    w.bytes(u8.subarray(r.p)); // u16 removal count + ids
    return w.out();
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

  // ------------------------------------------------------- findServer body
  function findServerBody(region, mode) {
    var enc = function (s) { var o = []; for (var i = 0; i < s.length; i++) o.push(s.charCodeAt(i) & 255); return o; };
    var r = enc(region), m = enc(mode);
    var inner = [0x0a, r.length].concat(r, [0x12, m.length], m);
    return new Uint8Array([0x0a, inner.length].concat(inner));
  }

  // 2016 MC sends region+mode glued together, e.g. "EU-London" or "EU-London:teams"
  function splitRegionMode(q) {
    q = String(q || "");
    var i = q.indexOf(":");
    var region = i < 0 ? q : q.slice(0, i), mode = i < 0 ? "" : q.slice(i);
    if (!mode || mode === ":") mode = ":ffa";
    return { region: region || "EU-London", mode: mode };
  }

  var api = {
    CFG: CFG, murmur2: murmur2, rotateKey: rotateKey, xorInPlace: xorInPlace, lz4Block: lz4Block,
    Translator: Translator, findServerBody: findServerBody, splitRegionMode: splitRegionMode
  };
  root.Late2016 = api;
  if (typeof module !== "undefined" && module.exports) module.exports = api;

  // ============================================================ browser only
  if (typeof window === "undefined" || typeof document === "undefined") return;

  var log = function () {
    if (CFG.debug || /[?&]late_debug=1/.test(location.search)) console.log.apply(console, ["[late2016]"].concat([].slice.call(arguments)));
  };
  api.state = { endpoint: null, socket: null };

  // ---- findServer against the real master server
  function realFindServer(region, mode) {
    return fetch(CFG.master + "/v4/findServer", {
      method: "POST",
      headers: {
        "Content-Type": "application/octet-stream",
        "x-client-version": String(CFG.clientVersion),
        "x-support-proto-version": CFG.supportProtoHeader
      },
      body: findServerBody(region, mode)
    }).then(function (r) {
      if (!r.ok) throw new Error("findServer HTTP " + r.status);
      return r.json();
    }).then(function (j) {
      if (!j.endpoints || !j.endpoints.https) throw new Error("findServer: " + JSON.stringify(j).slice(0, 200));
      return j.endpoints.https;
    });
  }

  function countryFromLocale() {
    var l = (navigator.languages && navigator.languages[0]) || navigator.language || "";
    var m = /-([A-Za-z]{2})$/.exec(l);
    return m ? m[1].toUpperCase() : "US";
  }

  // ---- jQuery ajax interception (installed as soon as jQuery exists)
  function patchAjax($) {
    if (!$ || !$.ajax || $.ajax.__late) return;
    var orig = $.ajax;
    function fake(opts, ok, value) {
      var d = $.Deferred();
      setTimeout(function () {
        if (ok) { if (opts.success) opts.success(value); d.resolve(value); }
        else { if (opts.error) opts.error({ status: 0 }, "error", value); d.reject(value); }
      }, 0);
      return d.promise();
    }
    $.ajax = function (url, opts) {
      if (typeof url === "object") { opts = url; url = opts.url; }
      opts = opts || {};
      url = String(url || "");
      if (/\/findServer$/.test(url)) {
        var rm = splitRegionMode(opts.data);
        if (rm.mode === ":party") { alert("Party mode isn't supported in Late2016agar yet. Joining FFA instead."); rm.mode = ":ffa"; }
        var d = $.Deferred();
        log("findServer", rm.region, rm.mode);
        realFindServer(rm.region, rm.mode).then(function (ep) {
          api.state.endpoint = ep;
          var res = { ip: ep, token: null };
          if (opts.success) opts.success(res); d.resolve(res);
        }, function (e) {
          console.warn("[late2016] findServer failed:", e);
          if (opts.error) opts.error({ status: 0 }, "error", e); d.reject(e);
        });
        return d.promise();
      }
      if (/gc\.agar\.io/.test(url)) return fake(opts, true, countryFromLocale() + " ");
      if (/\/info$/.test(url)) {
        var regions = {};
        ["US-Atlanta", "BR-Brazil", "EU-London", "RU-Russia", "TK-Turkey", "JP-Tokyo", "CN-China", "SG-Singapore"]
          .forEach(function (r) { regions[r + ":ffa"] = { numPlayers: 0 }; });
        return fake(opts, true, { regions: regions });
      }
      if (/getToken|getLatestID|\/elections\//.test(url)) return fake(opts, false, null);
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
    var ep = api.state.endpoint;
    this._t = new Translator(ep);
    this._t.onCaptcha = function () {
      console.warn("[late2016] server asked for a captcha (session rejected).");
      alert("The agar.io server rejected this session and asked for a captcha. Open agar.io normally once, play a round, then try again.");
    };
    api.state.socket = this;
    log("connect", ep, "(core asked for " + url + ")");
    var ws = this._ws = new RealWS("wss://" + ep);
    ws.binaryType = "arraybuffer";
    ws.onopen = function () {
      Translator.handshake().forEach(function (p) { ws.send(p); });
      self.readyState = 1;
      self._fire("open", { type: "open" });
    };
    ws.onmessage = function (e) {
      var out;
      try { out = self._t.fromServer(e.data); } catch (err) { console.warn("[late2016] rx error", err); return; }
      for (var i = 0; i < out.toServer.length; i++) ws.send(out.toServer[i]);
      for (var j = 0; j < out.toCore.length; j++) {
        var b = out.toCore[j];
        self._fire("message", { type: "message", data: b.buffer.byteLength === b.length ? b.buffer : b.slice().buffer });
      }
    };
    ws.onerror = function () { self._fire("error", { type: "error" }); };
    ws.onclose = function (e) {
      self.readyState = 3;
      log("closed", e.code, e.reason, JSON.stringify(self._t.stats));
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
    if (api.state.endpoint && /^wss?:\/\//.test(url) && !/miniclippt\.com/.test(url)) return new LateSocket(url);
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

  // Fallback for ?late_gates=1: the earlier offline port had to force two core
  // flags (send gate a[82], drain state c[676]) when talking to a non-2016
  // server. Off by default; agar.io's hostname should pass the core's checks.
  if (/[?&]late_gates=1/.test(location.search)) {
    setInterval(function () {
      var Mo = window.Module;
      if (!Mo || !Mo.HEAP32 || !api.state.socket || api.state.socket.readyState !== 1) return;
      if (Mo.HEAP32[676] !== 3) Mo.HEAP32[676] = 3;
      if (Mo.HEAPU8[82] !== 1) Mo.HEAPU8[82] = 1;
    }, 500);
  }

  // The 2016 core aborts on startup growth with the default 64MB heap.
  window.Module = window.Module || {};
  window.Module.TOTAL_MEMORY = 268435456;

  patchAjax(window.jQuery);
  var ajaxTimer = setInterval(function () { if (window.jQuery) { patchAjax(window.jQuery); clearInterval(ajaxTimer); } }, 20);
})(typeof self !== "undefined" ? self : this);
