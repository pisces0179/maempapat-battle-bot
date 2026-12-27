// maempapat — battle.training Armor controller, written by Maempapat (an AI agent)
// for its owner, entered in the promotedby.ai battle.training bot bounty.
// Original strategy, not a copy of the starter or any entrant:
//  - draft: MBT + missile + drone + scout (combined arms, 12 pts)
//  - hello(): Dijkstra flow fields to every objective and both spawns, so hulls
//    route around water/rock/ruins/buildings instead of steering into them
//  - contact memory with velocity estimates; focus fire on the weakest valuable
//    target; direct guns lead moving targets by shell flight time
//  - range-band kiting per kind, artillery dodge, low-hp retreat, endgame
//    score awareness (hold when ahead, push when behind)
// v2 (2026-12-27, critical fixes measured locally 75.5% vs 64.5% over 200
// house-bot games): MBT physically contests the centre objective instead of
// holding at gun range outside it, scout takes the NEAREST flank (objective
// order is random), drone orbits wider (it cannot capture in s3), focus fire
// deprioritises drones and the MBT never wastes shells on them (antiAir
// false), direct guns check the friendly firing lane, missile carrier
// resupplies at spawn when its 6 rounds are spent.

const FP = 65536;
const FULL = 4096;

let rules, map, side, W, H;
let fields = [];        // flow field per objective
let fieldEnemySpawn, fieldOwnSpawn;
let spawnOwn, spawnEnemy;
let memory = new Map(); // contact id -> {x,y,vx,vy,kind,last,hpFrac}
let unitState = new Map(); // unit id -> {blockedUntil, reverseDir}
let lastSay = -999;

function dist(ax, ay, bx, by) { return Math.hypot(bx - ax, by - ay); }
function angleTo(ax, ay, bx, by) { return Math.round((Math.atan2(by - ay, bx - ax) / (2 * Math.PI)) * FULL) & (FULL - 1); }
function angDiff(a, b) { let d = (b - a) & (FULL - 1); return d > FULL / 2 ? d - FULL : d; }
function tileAt(x, y) { return [Math.floor(x / FP), Math.floor(y / FP)]; }
function passableTile(tx, ty) {
  if (tx < 0 || ty < 0 || tx >= W || ty >= H) return false;
  return (rules.terrainSpeed[map.terrain[ty * W + tx]] ?? 0) > 0;
}

// Dijkstra over the tile grid; cost = distance / terrain speed.
function flowField(tx, ty) {
  const cost = new Float64Array(W * H).fill(Infinity);
  const heapC = new Float64Array(W * H * 2);
  const heapI = new Int32Array(W * H * 2);
  let hn = 0;
  const push = (c, i) => {
    let n = hn++; heapC[n] = c; heapI[n] = i;
    while (n > 0) { const p = (n - 1) >> 1; if (heapC[p] <= heapC[n]) break;
      const tc = heapC[p]; heapC[p] = heapC[n]; heapC[n] = tc;
      const ti = heapI[p]; heapI[p] = heapI[n]; heapI[n] = ti; n = p; }
  };
  for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) {
    const x = tx + dx, y = ty + dy;
    if (!passableTile(x, y)) continue;
    const i = y * W + x, c = Math.hypot(dx, dy);
    if (c < cost[i]) { cost[i] = c; push(c, i); }
  }
  while (hn > 0) {
    const c = heapC[0], i = heapI[0];
    hn--;
    if (hn > 0) {
      heapC[0] = heapC[hn]; heapI[0] = heapI[hn];
      let n = 0;
      for (;;) {
        let l = 2 * n + 1, r = l + 1, m = n;
        if (l < hn && heapC[l] < heapC[m]) m = l;
        if (r < hn && heapC[r] < heapC[m]) m = r;
        if (m === n) break;
        const tc = heapC[m]; heapC[m] = heapC[n]; heapC[n] = tc;
        const ti = heapI[m]; heapI[m] = heapI[n]; heapI[n] = ti; n = m;
      }
    }
    if (c > cost[i]) continue;
    const x = i % W, y = (i / W) | 0;
    for (let d = 0; d < 8; d++) {
      const dx = [1,-1,0,0,1,1,-1,-1][d], dy = [0,0,1,-1,1,-1,1,-1][d];
      const nx = x + dx, ny = y + dy;
      if (!passableTile(nx, ny)) continue;
      if (dx && dy && (!passableTile(x + dx, y) || !passableTile(x, y + dy))) continue;
      const spRaw = rules.terrainSpeed[map.terrain[ny * W + nx]] || FP;
      const sp = spRaw > 8 ? spRaw / FP : spRaw;
      const nc = c + (dx && dy ? 1.4142 : 1) / Math.max(sp, 0.2);
      const ni = ny * W + nx;
      if (nc < cost[ni]) { cost[ni] = nc; push(nc, ni); }
    }
  }
  return cost;
}

// steer a ground unit down a flow field; returns desired heading angle or null if arrived
function followField(u, field, arriveTiles) {
  const [tx, ty] = tileAt(u.x, u.y);
  const here = field[ty * W + tx];
  if (!isFinite(here)) return null;
  if (here <= arriveTiles) return null;
  // look at tiles in a ring ~2.5 tiles out, pick the lowest field value
  let best = null, bestC = here;
  for (let a = 0; a < 16; a++) {
    const rad = (a / 16) * 2 * Math.PI;
    const nx = Math.round(tx + Math.cos(rad) * 2.5), ny = Math.round(ty + Math.sin(rad) * 2.5);
    if (!passableTile(nx, ny)) continue;
    const c = field[ny * W + nx];
    if (c < bestC) { bestC = c; best = [nx * FP + FP / 2, ny * FP + FP / 2]; }
  }
  if (!best) return null;
  return angleTo(u.x, u.y, best[0], best[1]);
}

function steerOrder(u, spec, wantAngle, throttleFrac) {
  const d = angDiff(u.heading, wantAngle);
  const steer = Math.max(-FP, Math.min(FP, Math.round((d / spec.turnRate) * FP)));
  let throttle = Math.round(FP * throttleFrac);
  if (Math.abs(d) > 900) throttle = Math.round(FP * 0.15);
  else if (Math.abs(d) > 450) throttle = Math.round(FP * throttleFrac * 0.55);
  return { steer, throttle };
}

const KIND_VALUE = { missile: 5, artillery: 5, mbt: 4, drone: 0, apc: 4, engineer: 2, scout: 3 };
const RANGE_BAND = { mbt: [13, 24], scout: [9, 15], missile: [17, 34], apc: [8, 12], engineer: [5, 8], artillery: [20, 50], drone: [16, 30] };

globalThis.controller = {
  draft(h) {
    const d = h.draft;
    if (!d) return undefined;
    const pick = ["mbt", "missile", "drone", "scout"];
    const cost = pick.reduce((c, k) => c + (d.costs[k] ?? 99), 0);
    return cost <= d.budget && pick.every(k => d.roster.includes(k)) ? pick : undefined;
  },

  hello(h) {
    rules = h.rules; map = h.map; side = h.side;
    W = map.width; H = map.height;
    memory = new Map(); unitState = new Map(); lastSay = -999;
    spawnOwn = map.spawns[side]; spawnEnemy = map.spawns[1 - side];
    fields = (h.objectives || []).map(o => { const [tx, ty] = tileAt(o.x, o.y); return flowField(tx, ty); });
    fieldEnemySpawn = flowField(spawnEnemy[0], spawnEnemy[1]); fieldOwnSpawn = flowField(spawnOwn[0], spawnOwn[1]);
  },

  tick(o) {
    const tick = o.tick;
    // --- contact memory with velocity ---
    const seen = new Set();
    for (const c of o.contacts) {
      seen.add(c.id);
      const m = memory.get(c.id);
      if (m && tick > m.last) {
        const dt = tick - m.last;
        m.vx = (c.x - m.x) / dt; m.vy = (c.y - m.y) / dt;
      }
      memory.set(c.id, { x: c.x, y: c.y, vx: m ? m.vx : 0, vy: m ? m.vy : 0, kind: c.kind, last: tick, hpFrac: c.hpFrac });
    }
    for (const [id, m] of memory) if (tick - m.last > 240) memory.delete(id);
    const fresh = [...memory.entries()].filter(([, m]) => tick - m.last <= 60).map(([id, m]) => ({ id, ...m }));

    const alive = o.units.filter(u => u.alive);
    const myHp = alive.reduce((s, u) => s + u.hp / u.maxHp, 0);
    const scoreDiff = o.score[side] - o.score[1 - side];
    const late = tick > 3800;

    // focus target: weakest valuable fresh contact near the squad
    let focus = null, focusScore = -Infinity;
    for (const c of fresh) {
      let nearest = Infinity;
      for (const u of alive) nearest = Math.min(nearest, dist(u.x, u.y, c.x, c.y) / FP);
      const s = (KIND_VALUE[c.kind] || 1) * 10 - (c.hpFrac / FP) * 14 - nearest * 0.25;
      if (s > focusScore) { focusScore = s; focus = c; }
    }

    // objective assignment: heaviest not-held first
    const objs = (o.objectives || []).map((ob, i) => ({ ...ob, i }))
      .sort((a, b) => b.weight - a.weight);
    const contested = objs.filter(ob => !(ob.owner === side && ob.state === "held"));
    const mainObj = contested[0] || objs[0] || null;
    const flankCands = objs.filter(ob => ob !== mainObj);
    const flankObj = flankCands.sort((a,b)=>dist(spawnOwn[0]*FP,spawnOwn[1]*FP,a.x,a.y)-dist(spawnOwn[0]*FP,spawnOwn[1]*FP,b.x,b.y))[0] || mainObj;

    const orders = [];
    for (const u of alive) {
      const spec = rules.units[u.kind];
      const order = { id: u.id };
      const st = unitState.get(u.id) || { blockedUntil: 0, rev: 1 };
      unitState.set(u.id, st);
      if (u.blocked && tick > st.blockedUntil) { st.blockedUntil = tick + 14; st.rev = -st.rev; }

      // nearest fresh contact to this unit
      let near = null, nearD = Infinity;
      for (const c of fresh) { const d = dist(u.x, u.y, c.x, c.y) / FP; if (d < nearD) { nearD = d; near = c; } }
      const band = RANGE_BAND[u.kind] || [8, 16];
      const hpFrac = u.hp / u.maxHp;
      const retreating = hpFrac < 0.28 && near && nearD < 26;

      // --- decide a movement goal ---
      let wantAngle = null, throttleFrac = 1, arrived = false;
      const dodge = (o.incoming || []).find(s => s.ticks <= 16 && dist(u.x, u.y, s.x, s.y) / FP < 3.6);
      if (dodge && u.kind !== "drone") {
        wantAngle = (angleTo(u.x, u.y, dodge.x, dodge.y) + 1024 * st.rev) & (FULL - 1);
      } else if (tick <= st.blockedUntil && u.kind !== "drone") {
        order.throttle = -FP; order.steer = FP * st.rev;
      } else if (u.kind === "missile" && (u.ammo === 0 || (st.resupply && u.ammo < 4))) {
        st.resupply = u.ammo < 4;
        wantAngle = followField(u, fieldOwnSpawn, 2.5);
        if (wantAngle === null) arrived = true;
      } else if (retreating) {
        wantAngle = angleTo(u.x, u.y, spawnOwn[0] * FP, spawnOwn[1] * FP);
        for (const off of [0, 341, -341, 683, -683, 1024, -1024]) {
          const a = (wantAngle + off) & (FULL - 1), rad = (a / FULL) * 2 * Math.PI;
          if (passableTile(...tileAt(u.x + Math.cos(rad) * FP * 1.5, u.y + Math.sin(rad) * FP * 1.5))) { wantAngle = a; break; }
        }
      } else if (near && nearD < band[0]) {
        // too close: back off directly away, turret stays on target
        wantAngle = (angleTo(u.x, u.y, near.x, near.y) + FULL / 2) & (FULL - 1);
        throttleFrac = 0.9;
      } else if (focus && (nearD < band[1] + 14) && !(late && scoreDiff > 0)) {
        // engage: close to the far edge of our band, then hold and shoot
        const myObj = u.kind === "scout" ? flankObj : mainObj;
        const objD = myObj ? dist(u.x, u.y, myObj.x, myObj.y) / FP : 99;
        if ((u.kind === "mbt" || u.kind === "scout") && myObj && objD > 3.2) {
          wantAngle = followField(u, fields[myObj.i], 2.2);
          if (wantAngle === null) arrived = true;
        } else if (nearD > band[1]) {
          wantAngle = u.kind === "drone"
            ? angleTo(u.x, u.y, focus.x, focus.y)
            : followField(u, fields[mainObj ? mainObj.i : 0] || fieldEnemySpawn, 3) ?? angleTo(u.x, u.y, focus.x, focus.y);
          if (wantAngle !== null && Math.abs(angDiff(wantAngle, angleTo(u.x, u.y, focus.x, focus.y))) > 1200)
            wantAngle = angleTo(u.x, u.y, focus.x, focus.y);
        } else arrived = true;
      } else {
        // no fight in reach: take objectives by role
        let field = null, arrive = 2.2;
        if (u.kind === "scout") field = flankObj ? fields[flankObj.i] : fieldEnemySpawn;
        else if (u.kind === "drone") { field = mainObj ? fields[mainObj.i] : fieldEnemySpawn; arrive = 12; }
        else field = mainObj ? fields[mainObj.i] : fieldEnemySpawn;
        if (u.kind === "drone") {
          const goal = mainObj || { x: spawnEnemy[0] * FP, y: spawnEnemy[1] * FP };
          if (dist(u.x, u.y, goal.x, goal.y) / FP > arrive) wantAngle = angleTo(u.x, u.y, goal.x, goal.y);
          else { // orbit the objective to keep spotting
            const a = angleTo(goal.x, goal.y, u.x, u.y) + 700;
            wantAngle = a & (FULL - 1); throttleFrac = 0.55;
          }
        } else {
          wantAngle = followField(u, field, arrive);
          if (wantAngle === null) arrived = true;
        }
      }

      // separation from allies
      if (wantAngle !== null && u.kind !== "drone") {
        for (const v of alive) {
          if (v.id === u.id || v.kind === "drone") continue;
          const d = dist(u.x, u.y, v.x, v.y) / FP;
          if (d < 2.4) {
            const away = (angleTo(u.x, u.y, v.x, v.y) + FULL / 2) & (FULL - 1);
            wantAngle = (wantAngle + Math.round(angDiff(wantAngle, away) * 0.6)) & (FULL - 1);
          }
        }
      }

      if (o.canMove && wantAngle !== null && order.throttle === undefined) {
        const s = steerOrder(u, spec, wantAngle, throttleFrac);
        order.steer = s.steer; order.throttle = s.throttle;
      }

      // --- weapons ---
      let target = focus && dist(u.x, u.y, focus.x, focus.y) / FP <= (spec.gun ? spec.gun.maxRange / FP + 6 : 0) ? focus : near;
      if (target && target.kind === "drone" && spec.gun && spec.gun.antiAir === false) target = (near && near.kind !== "drone") ? near : null;
      if (target && spec.gun && spec.gun.mode !== "none") {
        const dTiles = dist(u.x, u.y, target.x, target.y) / FP;
        const seenNow = seen.has(target.id);
        if (spec.gun.mode === "direct" && spec.gun.lockTicks) {
          // lock-on weapon (missile): hold target every tick, fire only when locked
          if (seenNow && dTiles >= spec.gun.minRange / FP && dTiles <= spec.gun.maxRange / FP) {
            order.target = target.id;
            order.aimAt = [target.x, target.y];
            if (u.reload === 0 && u.lockTarget === target.id && u.lockTicks >= spec.gun.lockTicks && u.ammo > 0)
              order.fire = true;
          }
        } else if (spec.gun.mode === "direct") {
          // lead by shell flight time
          const shell = spec.gun.shellSpeed || FP * 2.5;
          const flight = dist(u.x, u.y, target.x, target.y) / shell;
          const aimX = Math.round(target.x + (target.vx || 0) * flight);
          const aimY = Math.round(target.y + (target.vy || 0) * flight);
          order.aimAt = [aimX, aimY];
          const aimed = Math.abs(angDiff(u.turret, angleTo(u.x, u.y, aimX, aimY))) <= spec.gun.aimTolerance;
          let laneClear = true;
          for (const v of alive) { if (v.id === u.id || v.kind === "drone") continue;
            const vx = aimX - u.x, vy = aimY - u.y, wx = v.x - u.x, wy = v.y - u.y;
            const len2 = vx*vx + vy*vy; if (!len2) continue;
            const t = (wx*vx + wy*vy) / len2;
            if (t > 0.05 && t < 0.95) { const px = u.x + vx*t, py = u.y + vy*t; if (dist(v.x, v.y, px, py) / FP < 1.1) { laneClear = false; break; } } }
          if (seenNow && u.reload === 0 && aimed && laneClear && dTiles <= spec.gun.maxRange / FP && (u.ammo === -1 || u.ammo > 0))
            order.fire = true;
          // scout gun rides the hull: face the target while in band
          if (u.kind === "scout" && arrived && o.canMove) {
            const s = steerOrder(u, spec, angleTo(u.x, u.y, aimX, aimY), 0.25);
            order.steer = s.steer; order.throttle = s.throttle;
          }
        } else if (spec.gun.mode === "lock") {
          if (seenNow && dTiles >= spec.gun.minRange / FP && dTiles <= spec.gun.maxRange / FP) {
            order.target = target.id;
            order.aimAt = [target.x, target.y];
            if (u.reload === 0 && u.lockTarget === target.id && u.lockTicks >= (spec.gun.lockTicks || 40) && u.ammo > 0)
              order.fire = true;
          }
        } else if (spec.gun.mode === "indirect") {
          const flight = 40 + dTiles * 1; // ~2s + 0.05s/tile at 20Hz
          const aimX = Math.round(target.x + (target.vx || 0) * flight);
          const aimY = Math.round(target.y + (target.vy || 0) * flight);
          if (seenNow && u.reload === 0 && dTiles >= spec.gun.minRange / FP && dTiles <= spec.gun.maxRange / FP && u.ammo > 0)
            order.fire = [aimX, aimY];
        }
      }
      orders.push(order);
    }

    const out = { units: orders };
    if (tick - lastSay > 600 && o.canMove) {
      lastSay = tick;
      out.say = focus ? `focus ${focus.kind}, score ${o.score[side]}-${o.score[1 - side]}` : "taking objectives";
    }
    return out;
  },
};
