// node --test test/multibox.sim.test.js
// Multibox simulation: one server, two connections that number cells their own way and get each
// tick a few ms apart (in either order), our cells splitting and merging back, enemies around.
// Each connection's packets go through the same steps as LateSocket (aliasIds -> World ->
// mergeForCore -> dedupeBoxes / findGhosts) into a model of the 2016 core. Checked every tick:
// the core never keeps a cell as ours that isn't one of our live cells, and never keeps a cell
// that is gone (a frozen "ghost"), nor two cells for one.
const test = require("node:test");
const assert = require("node:assert");
const L = require("../site/js/shim.js");

function rng(seed) { let s = seed >>> 0; return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 4294967296); }

function packet(eats, cells, removed) { // eats [[eater, eaten]], cells [[id,x,y,size,isNew,flags]], removed [id]
  const b = [16, eats.length & 255, eats.length >> 8];
  const u32 = (v) => [v & 255, v >>> 8 & 255, v >>> 16 & 255, v >>> 24 & 255];
  const i32 = (v) => { const a = new Uint8Array(4); new DataView(a.buffer).setInt32(0, v, true); return [...a]; };
  for (const [e, d] of eats) b.push(...u32(e), ...u32(d));
  for (const [id, x, y, size, isNew, flags] of cells) {
    b.push(...u32(id), ...i32(Math.round(x)), ...i32(Math.round(y)), size & 255, size >> 8, (flags || 0) | (isNew ? 0x02 : 0));
    if (isNew) b.push(10, 20, 30);
  }
  b.push(0, 0, 0, 0, removed.length & 255, removed.length >> 8);
  for (const r of removed) b.push(...u32(r));
  return Uint8Array.from(b);
}

// the 2016 core, as far as multibox cares: op 32 adds an id to its own-id list (only op 20/18
// clear it); a cell is ours while it exists with an id on that list (agario.core: vectors +576 / +588)
function Core() { this.cells = new Map(); this.ownIds = new Set(); }
Object.defineProperty(Core.prototype, "own", { get() { const o = new Set(); for (const id of this.cells.keys()) if (this.ownIds.has(id)) o.add(id); return o; } });
Core.prototype.apply = function (u8) {
  const op = u8[0], dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  if (op === 18) { this.cells.clear(); this.ownIds.clear(); return; }
  if (op === 20) { this.ownIds.clear(); return; }
  if (op === 32) { this.ownIds.add(dv.getUint32(1, true)); return; }
  if (op !== 16) return;
  let p = 1; const eat = dv.getUint16(p, true); p += 2;
  for (let i = 0; i < eat; i++) { const d = dv.getUint32(p + 4, true); this.cells.delete(d); p += 8; }
  for (;;) {
    const id = dv.getUint32(p, true); p += 4; if (!id) break;
    const x = dv.getInt32(p, true), y = dv.getInt32(p + 4, true); p += 10;
    const fl = u8[p++]; if (fl & 0x80) p++; if (fl & 0x02) p += 3;
    if (fl & 0x04) { while (u8[p]) p++; p++; } if (fl & 0x08) { while (u8[p]) p++; p++; }
    this.cells.set(id, { x, y });
  }
  const n = dv.getUint16(p, true); p += 2;
  for (let i = 0; i < n; i++) { const r = dv.getUint32(p, true); this.cells.delete(r); p += 4; }
};

function simulate(seed, ticks) {
  const rand = rng(seed);
  let nextPid = 1;
  const phys = new Map(); // pid -> { x, y, vx, vy, size, owner: 0|1|null, main, born }
  const add = (o) => { const pid = nextPid++; phys.set(pid, Object.assign({ vx: 0, vy: 0 }, o)); return pid; };
  // our two players (connection 0 and 1) and a few enemies and food
  const mains = [add({ x: -300, y: 0, size: 120, owner: 0 }), add({ x: 300, y: 0, size: 120, owner: 1 })];
  for (let i = 0; i < 6; i++) add({ x: rand() * 2000 - 1000, y: rand() * 2000 - 1000, size: 40 + rand() * 60, owner: null });
  for (let i = 0; i < 30; i++) add({ x: rand() * 2000 - 1000, y: rand() * 2000 - 1000, size: 10, owner: null, food: true });

  // per connection: local ids, what it has seen, and its raw ownIds (like the translator's)
  const conns = [0, 1].map((c) => ({ local: new Map(), seen: new Set(), ownLocal: [], queue: [] }));
  let nextLocal = [100000, 900000];
  const localOf = (c, pid) => { let l = conns[c].local.get(pid); if (!l) { l = nextLocal[c] += 1 + Math.floor(rand() * 7); conns[c].local.set(pid, l); } return l; };

  // shim side (same as LateSocket)
  const core = new Core();
  const boxes = [0, 1].map((c) => {
    const box = { idx: c, ids: { alias: {}, claimed: {} }, world: new L.World() };
    box.own = () => conns[c].ownLocal.map((id) => { const v = box.ids.alias[id]; return v === undefined ? id : v; });
    return box;
  });
  const known = {}, owner = {}, coreOwn = {}, since = {}, dead = {}, ownEver = {};
  const toCore = (b) => {
    const op = b[0];
    if (op === 32) { const oid = new DataView(b.buffer, b.byteOffset).getUint32(1, true); coreOwn[oid] = 1; ownEver[oid] = 1; }
    else if (op === 18 || op === 20) for (const k in coreOwn) delete coreOwn[k];
    else if (op === 16) L.cellsGone(b).forEach((g) => delete coreOwn[g]);
    core.apply(b);
  };
  const drop = (ids, ghosts) => {
    const gone = ids.filter((i) => ghosts || known[i]);
    ids.forEach((i) => { delete known[i]; delete owner[i]; if (ghosts) dead[i] = 1; });
    if (gone.length) toCore(packet([], [], gone));
  };
  let now = 0;
  const receive = (c, b) => {
    const box = boxes[c], other = boxes[1 - c];
    const op = b[0];
    if (op === 16 || op === 32) L.aliasIds(b, box.ids, other.world);
    box.world.apply(b);
    if (op === 16) {
      toCore(L.mergeForCore(b, c, [boxes[0].world, boxes[1].world], [boxes[0].own(), boxes[1].own()], known, owner, { dead, ownEver }));
      drop(L.dedupeBoxes(boxes, known), false);
      drop(L.findGhosts(coreOwn, since, boxes, now), true);
    } else if (op === 32) toCore(b);
  };

  const issues = [];
  for (let tick = 0; tick < ticks; tick++) {
    now = tick * 40;
    const events = { eats: [], born: [] };
    // our players split now and then (pieces fly fast), and pieces merge back after a while
    for (const c of [0, 1]) {
      const m = phys.get(mains[c]);
      if (rand() < 0.08 && m.size > 60) {
        const n = 1 + Math.floor(rand() * 3);
        for (let k = 0; k < n; k++) {
          const ang = rand() * Math.PI * 2, size = Math.max(12, Math.round(m.size * (0.15 + rand() * 0.3)));
          const pid = add({ x: m.x, y: m.y, vx: Math.cos(ang) * (120 + rand() * 80), vy: Math.sin(ang) * (120 + rand() * 80), size, owner: c, born: tick });
          events.born.push(pid);
        }
      }
    }
    for (const [pid, o] of phys) {
      if (o.owner !== null && o.born !== undefined && tick - o.born > 6 + Math.floor(rand() * 20) && rand() < 0.3) {
        events.eats.push([mains[o.owner], pid]); phys.delete(pid);
      }
    }
    if (rand() < 0.1) { // an enemy eats some food
      const food = [...phys.entries()].find(([, o]) => o.food);
      const enemy = [...phys.entries()].find(([, o]) => o.owner === null && !o.food);
      if (food && enemy) { events.eats.push([enemy[0], food[0]]); phys.delete(food[0]); }
    }
    for (const o of phys.values()) { o.x += o.vx; o.y += o.vy; o.vx *= 0.7; o.vy *= 0.7; if (!o.food && o.owner === null) { o.x += (rand() - 0.5) * 20; o.y += (rand() - 0.5) * 20; } }

    // what each connection gets this tick (exact same positions: same tick)
    for (const c of [0, 1]) {
      const conn = conns[c], pk = [];
      for (const pid of events.born) if (phys.get(pid).owner === c) pk.push(Uint8Array.from([32, ...(() => { const l = localOf(c, pid); return [l & 255, l >>> 8 & 255, l >>> 16 & 255, l >>> 24 & 255]; })()]));
      const eats = events.eats.filter(([e, d]) => conn.seen.has(d)).map(([e, d]) => [localOf(c, e), localOf(c, d)]);
      events.eats.forEach(([, d]) => conn.seen.delete(d));
      const cells = [];
      for (const [pid, o] of phys) {
        const isNew = !conn.seen.has(pid); conn.seen.add(pid);
        if (isNew || !o.food) cells.push([localOf(c, pid), o.x, o.y, Math.round(o.size), isNew]);
      }
      pk.push(packet(eats, cells, []));
      // raw ownIds like the translator: 32 adds, eat/removal prunes
      conn.queue.push(...pk.map((p) => ({ tick, p })));
    }
    // deliver in either order, sometimes holding one connection a tick behind
    const order = rand() < 0.5 ? [0, 1] : [1, 0];
    for (const c of order) {
      const conn = conns[c];
      const hold = rand() < 0.3;
      const ready = conn.queue.filter((q) => !hold || q.tick < tick);
      conn.queue = conn.queue.filter((q) => ready.indexOf(q) < 0);
      for (const { p } of ready) {
        if (p[0] === 32) conn.ownLocal.push(new DataView(p.buffer).getUint32(1, true));
        if (p[0] === 16) {
          const gone = L.cellsGone(p);
          conn.ownLocal = conn.ownLocal.filter((id) => gone.indexOf(id) < 0);
        }
        receive(c, new Uint8Array(p));
      }
    }

    // checks (once both connections are up to date)
    if (conns[0].queue.length || conns[1].queue.length) continue;
    const liveOwn = new Set();
    for (const [pid, o] of phys) if (o.owner !== null) for (const c of [0, 1]) {
      const l = conns[c].local.get(pid); if (l === undefined) continue;
      const v = boxes[c].ids.alias[l]; liveOwn.add(v === undefined ? l : v);
    }
    for (const id of core.own) if (!liveOwn.has(id)) issues.push({ tick, kind: "ghost own", id });
    // every core cell must stand for a live physical cell, once
    const coreToPid = new Map();
    for (const c of [0, 1]) for (const [pid, l] of conns[c].local) {
      if (!phys.has(pid)) continue;
      const v = boxes[c].ids.alias[l]; const id = v === undefined ? l : v;
      if (!coreToPid.has(id)) coreToPid.set(id, pid);
    }
    for (const id of core.cells.keys()) if (!coreToPid.has(id)) issues.push({ tick, kind: "ghost cell", id });
    const perPid = new Map();
    for (const id of core.cells.keys()) { const pid = coreToPid.get(id); if (pid === undefined) continue; perPid.set(pid, (perPid.get(pid) || 0) + 1); }
    for (const [pid, n] of perPid) if (n > 1 && tick - (phys.get(pid).born || 0) > 3) issues.push({ tick, kind: "duplicate", pid, n });
  }
  return issues;
}

test("multibox simulation: no ghost own cells, no ghost cells, no lasting duplicates", () => {
  const all = [];
  for (let seed = 1; seed <= 40; seed++) {
    const issues = simulate(seed, 400);
    // a ghost may live up to the safety net's second (25 ticks); report what outlives it
    const byId = new Map();
    for (const i of issues) { const k = i.kind + ":" + (i.id || i.pid); const e = byId.get(k) || { first: i.tick, last: i.tick, kind: i.kind }; e.last = i.tick; byId.set(k, e); }
    for (const [k, e] of byId) if (e.last - e.first >= 30) all.push({ seed, k, ticks: e.last - e.first + 1 });
  }
  assert.deepStrictEqual(all.slice(0, 10), []);
});
