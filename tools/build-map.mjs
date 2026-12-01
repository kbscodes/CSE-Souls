/**
 * Writes shared/mapData.ts for the demo world, the Whispering Woods: a spawn clearing ringed by dark woods, one
 * straight road north to Mistgate, and Hartlof The Bull's walled arena behind its fog gate. Every fixed place comes
 * from shared/layout.ts; this file turns them into props, colliders, flames and relics, and scatters the woods
 * with a seeded random, so every build gets the same world.
 *
 * Colliders store their sine and cosine here because Math.sin may round differently between browsers, and the
 * client and server must agree on collision. The ground is flat wherever anyone can walk; client/src/game/world.ts
 * raises the land outside the woods edge into wooded hills and stands the props there on it.
 *
 * Run (tsx loads shared/layout.ts):
 *   cd server && node --import tsx ../tools/build-map.mjs
 * Then check it:
 *   client/node_modules/.bin/esbuild tools/check-map.ts --bundle --platform=node --format=esm --outfile=/tmp/x.mjs && node /tmp/x.mjs
 */
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as L from '../shared/layout.ts';

const OUT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'shared', 'mapData.ts');

function makeRandom(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const round = (value, places = 100) => Math.round(value * places) / places;
const smooth = (a, b, x) => {
  const t = Math.min(1, Math.max(0, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
};

/* ---------- Output buffers ---------- */

const colliders = [];
const batches = new Map();
const fires = [];
const spires = [];
const relics = [];

function prop(file, node, x, z, yaw = 0, scale = 1, { y = 0, tilt = 0 } = {}) {
  const key = `${file}|${node}|${round(y)}|${round(tilt)}`;
  let batch = batches.get(key);
  if (!batch) {
    batch = { file, node, items: [] };
    if (y) batch.y = round(y);
    if (tilt) batch.tilt = round(tilt);
    batches.set(key, batch);
  }
  batch.items.push(round(x), round(z), round(yaw), round(scale));
}
const circle = (x, z, r) => colliders.push({ t: 'c', x: round(x), z: round(z), r: round(r) });
/** Same rotation as a prop with this yaw, so a rectangle lines up with the mesh it stands for. */
function rect(x, z, hw, hd, yaw = 0) {
  colliders.push({
    t: 'r',
    x: round(x),
    z: round(z),
    hw: round(hw),
    hd: round(hd),
    sin: round(Math.sin(yaw), 100000),
    cos: round(Math.cos(yaw), 100000),
  });
}
const fire = (x, y, z, size) => fires.push(round(x), round(y), round(z), round(size));
const spire = (x, y, z, radius, height) => spires.push(round(x), round(y), round(z), round(radius), round(height));
const relic = (kind, x, z, yaw, scale) => relics.push({ kind, x: round(x), z: round(z), yaw: round(yaw, 1000), scale: round(scale) });

function castle(node, x, z, yaw = 0, scale = 1, options) {
  // The large rubble model is bricks stacked with overhangs, which look like they're floating.
  // A low spread of small piles, all flat on the ground, reads better as a heap.
  if (node === 'rubble_large') {
    const across = Math.cos(yaw) * 1.1 * scale;
    const along = Math.sin(yaw) * 1.1 * scale;
    castle('rubble_small', x, z, yaw, scale * 1.2);
    castle('rubble_small', x + across, z - along, yaw + 2.1, scale * 0.9);
    castle('rocks_small', x - across, z + along, yaw + 4.2, scale * 0.8);
    castle('rocks_small', x + along, z + across, yaw + 1, scale * 0.7);
    return;
  }
  prop('castle', node, x, z, yaw, scale, options);
}
const props = (node, ...rest) => prop('props', node, ...rest);
const forest = (node, ...rest) => prop('forest', node, ...rest);

/**
 * A point in a structure's own frame: u along its right hand, w along the way its front faces. A yaw turns a
 * prop's local +X to (cos yaw, -sin yaw) and its local +Z to (sin yaw, cos yaw).
 */
const local = (x, z, yaw, u, w) => ({ x: x + u * Math.cos(yaw) + w * Math.sin(yaw), z: z - u * Math.sin(yaw) + w * Math.cos(yaw) });

/* ---------- Lines, the play area, and ground kept open ---------- */

function distToLine(line, x, z) {
  let best = Infinity;
  for (let i = 0; i + 3 < line.length; i += 2) {
    const ax = line[i];
    const az = line[i + 1];
    const dx = line[i + 2] - ax;
    const dz = line[i + 3] - az;
    const t = Math.min(1, Math.max(0, ((x - ax) * dx + (z - az) * dz) / (dx * dx + dz * dz)));
    best = Math.min(best, Math.hypot(x - ax - dx * t, z - az - dz * t));
  }
  return best;
}
const distToRoad = (x, z) => distToLine(L.ROAD, x, z);
const distToTrail = (x, z) => Math.min(...L.TRAILS.map((line) => distToLine(line, x, z)));
const distToEdge = (x, z) => distToLine(L.WOODS_EDGE, x, z);
const fromArena = (x, z) => Math.hypot(x - L.ARENA.x, z - L.ARENA.z);

/** The walkable area's outline: the woods edge chain, closed by the arena's ring round the north. */
const PLAY = (() => {
  const points = [...L.WOODS_EDGE];
  const n = points.length;
  const start = Math.atan2(points[n - 1] - L.ARENA.z, points[n - 2] - L.ARENA.x);
  let end = Math.atan2(points[1] - L.ARENA.z, points[0] - L.ARENA.x);
  // The chain ends on the west side and starts on the east; the arc goes the long way round, through the north.
  while (end < start) end += Math.PI * 2;
  for (let i = 1; i < 48; i += 1) {
    const a = start + ((end - start) * i) / 48;
    points.push(L.ARENA.x + Math.cos(a) * L.ARENA.wallRadius, L.ARENA.z + Math.sin(a) * L.ARENA.wallRadius);
  }
  return points;
})();
function insidePlay(x, z) {
  let inside = false;
  const n = PLAY.length / 2;
  for (let i = 0, j = n - 1; i < n; j = i, i += 1) {
    const xi = PLAY[i * 2];
    const zi = PLAY[i * 2 + 1];
    const xj = PLAY[j * 2];
    const zj = PLAY[j * 2 + 1];
    if (zi > z !== zj > z && x < ((xj - xi) * (z - zi)) / (zj - zi) + xi) inside = !inside;
  }
  return inside;
}
/** Meters outside the play area: 0 inside it. */
function outside(x, z) {
  if (insidePlay(x, z)) return 0;
  return distToLine([...PLAY, PLAY[0], PLAY[1]], x, z);
}
const inClearing = (x, z, pad = 0) => L.CLEARINGS.some((c) => Math.hypot(x - c.x, z - c.z) < c.radius + pad);

/* Open ground that scatter must leave alone: circles with a radius. */
const keepOut = [];
const reserve = (x, z, r) => keepOut.push({ x, z, r });
const isReserved = (x, z, pad = 0) => keepOut.some((c) => Math.hypot(x - c.x, z - c.z) < c.r + pad);

/** A cheap way to ask if a spot overlaps an existing collider, so scatter can't jam a passage. */
function hitsCollider(x, z, pad) {
  for (const c of colliders) {
    if (c.t === 'c') {
      if (Math.hypot(x - c.x, z - c.z) < c.r + pad) return true;
    } else {
      const dx = x - c.x;
      const dz = z - c.z;
      const lx = Math.abs(dx * c.cos - dz * c.sin);
      const lz = Math.abs(dx * c.sin + dz * c.cos);
      if (lx < c.hw + pad && lz < c.hd + pad) return true;
    }
  }
  return false;
}

/* ---------- Building blocks ---------- */

const WALL_HALF_DEPTH = 0.23;

/** Yaw that lays a prop's local +X along the line from a to b. */
const yawAlong = (ax, az, bx, bz) => Math.atan2(-(bz - az), bx - ax);

/** A stack of tower sections. Their stubby 9 m height is why the art director wanted them stacked. */
function towerStack(node, x, z, scale, courses, { base = node, roof = true, yaw = 0 } = {}) {
  const section = 9 * scale;
  for (let course = 0; course < courses; course += 1) {
    castle(course === 0 ? base : node, x, z, yaw, scale, { y: course * section });
  }
  const radius = node === 'tower_round' ? 4.3 * scale : 4.7 * scale;
  if (roof) spire(x, courses * section - 0.4 * scale, z, radius, radius * 3.2);
}
function roundTower(x, z, scale, courses, options) {
  towerStack('tower_round', x, z, scale, courses, options);
  circle(x, z, 3.9 * scale);
}

function pillar(node, x, z, scale, radius = 0.42) {
  castle(node, x, z, 0, scale);
  circle(x, z, radius * scale);
}

// Only the trees that passed the art review. Radii are the measured trunk, a bit tighter on the big crowns.
const WOOD_TREES = [
  ['tree_pine_c', 0.27, 52],
  ['tree_gnarled_a', 0.5, 18],
  ['tree_gnarled_b', 0.52, 12],
  ['tree_gnarled_c', 0.62, 10],
  ['tree_snag', 0.22, 8],
];
// Past the edge, where nobody walks, the canopy is darker and older.
const DEEP_TREES = [
  ['tree_pine_c', 0.27, 44],
  ['tree_gnarled_a', 0.5, 22],
  ['tree_gnarled_b', 0.52, 14],
  ['tree_gnarled_c', 0.62, 14],
  ['tree_snag', 0.22, 6],
];
function picker(list) {
  const total = list.reduce((sum, tree) => sum + tree[2], 0);
  return (random) => {
    let roll = random() * total;
    for (const tree of list) {
      roll -= tree[2];
      if (roll <= 0) return tree;
    }
    return list[0];
  };
}
const pickWoodTree = picker(WOOD_TREES);
const pickDeepTree = picker(DEEP_TREES);
/** The pine is the smallest tree, so it grows taller to make a full canopy. */
const treeScale = (node, random) => (node === 'tree_pine_c' ? 1.2 + random() * 0.6 : 0.9 + random() * 0.5);

function poisson(random, minX, maxX, minZ, maxZ, gap, tries, accept) {
  const points = [];
  const cell = gap;
  const grid = new Map();
  const key = (x, z) => `${Math.floor(x / cell)},${Math.floor(z / cell)}`;
  for (let i = 0; i < tries; i += 1) {
    const x = minX + random() * (maxX - minX);
    const z = minZ + random() * (maxZ - minZ);
    if (!accept(x, z)) continue;
    let clear = true;
    const cx = Math.floor(x / cell);
    const cz = Math.floor(z / cell);
    for (let a = cx - 1; a <= cx + 1 && clear; a += 1) {
      for (let b = cz - 1; b <= cz + 1 && clear; b += 1) {
        for (const other of grid.get(`${a},${b}`) ?? []) {
          if (Math.hypot(other.x - x, other.z - z) < gap) clear = false;
        }
      }
    }
    if (!clear) continue;
    const point = { x, z };
    points.push(point);
    const k = key(x, z);
    grid.set(k, [...(grid.get(k) ?? []), point]);
  }
  return points;
}

/* ---------- Hills (scenery only: the land past the woods rolls away to the horizon) ---------- */

const hills = [];
function addHill(x, z, rx, rz, height, yaw) {
  hills.push(round(x), round(z), round(rx), round(rz), round(height), round(yaw, 1000));
}

/* ---------- Fixed places: reserved first, so scatter stays out of them ---------- */

L.GRACES.forEach((g) => reserve(g.x, g.z, 4));
L.CHESTS.forEach((c) => reserve(c.x, c.z, 3));
L.CAMPS.forEach((c) => reserve(c.x, c.z, c.kind === 'bull' ? 5 : 3));
reserve(L.SPAWN.x, L.SPAWN.z, L.SPAWN.radius + 1);

// The stones are the only solid-looking part, and nothing blocks. The glow and digits are drawn by client/src/game/graces.ts.
for (const g of L.GRACES) props('bonfire_unlit', g.x, g.z, g.id * 1.3, 1);

/* ---------- The arena: Hartlof The Bull's ring wall and its gate ---------- */

const ARENA_MODULES = 22;
/** Wall modules stand tangent to the ring, their middles exactly on the wall's centre line. */
const ARENA_CHORD = 2 * L.ARENA.wallRadius * Math.tan(Math.PI / ARENA_MODULES);
const ARENA_SCALE = ARENA_CHORD / 6;
const GATE_ANGLE = Math.atan2(L.FOG_GATE.z - L.ARENA.z, L.FOG_GATE.x - L.ARENA.x);
const ringPoint = (angle, radius) => ({ x: L.ARENA.x + Math.cos(angle) * radius, z: L.ARENA.z + Math.sin(angle) * radius });
/** The yaw that faces the arena's centre from a point on the ring at this angle. Its local +X runs along the wall. */
const inwardYaw = (angle) => Math.atan2(-Math.cos(angle), -Math.sin(angle));

function arena(random) {
  const s = ARENA_SCALE;
  const hd = WALL_HALF_DEPTH * s + 0.05;
  // Modules counted from the gate, which is module 0. Some stretches far from the gate have fallen.
  const broken = new Set([6, 7, 15]);
  const low = new Set([10, 12]);
  for (let i = 0; i < ARENA_MODULES; i += 1) {
    const angle = GATE_ANGLE + (i / ARENA_MODULES) * Math.PI * 2;
    const { x, z } = ringPoint(angle, L.ARENA.wallRadius);
    const yaw = inwardYaw(angle);
    if (i === 0) continue;
    const node = broken.has(i) ? 'wall_ruin' : low.has(i) ? 'wall' : 'wall_crenel';
    castle(node, x, z, yaw, s);
    rect(x, z, ARENA_CHORD / 2 + 0.15, hd, yaw);
    // Fallen blocks at the foot of the broken stretches, inside and out.
    if (broken.has(i)) {
      for (const side of [-1, 1]) {
        const at = ringPoint(angle + (random() - 0.5) * 0.08, L.ARENA.wallRadius + side * (1.6 + random()));
        if (side > 0) castle('rubble_large', at.x, at.z, random() * 6.28, 0.9 + random() * 0.3);
        else castle('rubble_small', at.x, at.z, random() * 6.28, 0.8 + random() * 0.3);
      }
    }
  }

  // The gate: a round-arched gatehouse two courses tall, open between its posts, where the mist hangs.
  const gate = L.FOG_GATE;
  const gateYaw = inwardYaw(GATE_ANGLE);
  castle('wall_gate_round', gate.x, gate.z, gateYaw, s);
  castle('wall_crenel', gate.x, gate.z, gateYaw, s, { y: 6 * s });
  castle('banner_over_arch', gate.x, gate.z, gateYaw, s);
  castle('banner_over_arch', gate.x, gate.z, gateYaw + Math.PI, s);
  // The posts: solid from 3.4 m to just past the wall module's end on each side, nothing nearer the middle.
  for (const side of [-1, 1]) {
    const across = side * 4.18;
    rect(gate.x + gate.nz * across, gate.z - gate.nx * across, 0.78, 0.9, Math.atan2(gate.nx, gate.nz));
    castle('pillar_buttress', gate.x + gate.nz * side * 5.1, gate.z - gate.nx * side * 5.1 + gate.nz * 0.55, 0, s * 0.95);
    // A crimson banner either side of the arch, on the road side, to frame it from far down the road.
    castle('banner_crimson', gate.x + gate.nz * side * 6.6, gate.z + gate.nz * 0.5, 0, 1.7, { y: 5.4 });
  }
  reserve(gate.x, gate.z, 6);

  // Towers on the ring: two flanking the gate, and six round the far side.
  for (const [offset, courses, roof] of [
    [0.3, 2, true],
    [-0.3, 2, true],
    [0.96, 2, true],
    [-0.96, 2, false],
    [1.83, 2, false],
    [-1.83, 2, true],
    [2.62, 3, true],
    [-2.62, 2, true],
  ]) {
    const scale = Math.abs(offset) < 0.5 ? 0.88 : 1;
    const { x, z } = ringPoint(GATE_ANGLE + offset, 36.2);
    roundTower(x, z, scale, courses, { roof });
    if (!roof) {
      castle('rubble_large', x + (random() - 0.5) * 4, z + (random() - 0.5) * 4, random() * 6.28, 1.1);
    }
  }

  // Banners hung on the inside of the wall, and braziers burning in front of it.
  for (let i = 1; i < ARENA_MODULES; i += 1) {
    if (i === 11) continue; // behind the chalkboard
    const angle = GATE_ANGLE + (i / ARENA_MODULES) * Math.PI * 2;
    if (i % 2 === 0 && !broken.has(i)) {
      const { x, z } = ringPoint(angle, L.ARENA.wallRadius - 0.62);
      castle(i % 4 === 0 ? 'banner_crimson' : 'banner_torn_crimson', x, z, inwardYaw(angle), 1.55, { y: 4.2 });
    }
  }
  for (const offset of [0.42, -0.42, 1.2, -1.2, 2.0, -2.0, 2.62, -2.62]) {
    const angle = GATE_ANGLE + offset;
    const { x, z } = ringPoint(angle, 32.7);
    const scale = 1.3;
    props('brazier_unlit', x, z, 0, scale);
    circle(x, z, 0.4 * scale * 0.95);
    fire(x, 1.6 * scale, z, 0.6 * scale);
  }

  // Bones and old armour where others fell, near the wall, out of the way. Nothing solid within 31.5 m.
  for (let i = 0; i < 26; i += 1) {
    const angle = random() * Math.PI * 2;
    const r = 20 + random() * 11;
    const { x, z } = ringPoint(angle, r);
    if (Math.abs(x - gate.x) < 5 && z > -104) continue;
    const roll = random();
    if (roll < 0.45) props('skull', x, z, random() * 6.28, 1.1 + random() * 0.5);
    else if (roll < 0.6) props('chain_coil', x, z, random() * 6.28, 1.2);
    else if (roll < 0.8) castle('rocks_small', x, z, random() * 6.28, 0.5 + random() * 0.4);
    else props('pot_broken', x, z, random() * 6.28, 1);
  }
  // Candles round the professor's lectern.
  const lectern = L.GRACES.find((g) => g.boss);
  if (lectern) {
    for (const [dx, dz] of [[-3.2, -1.4], [3.2, -1.4], [-2.4, 2.4], [2.6, 2.2]]) props('candles', lectern.x + dx, lectern.z + dz, dx, 1.3);
  }
}

/* ---------- The woods edge: a solid line hidden in a thicket ---------- */

function woodsEdge(random) {
  const edge = L.WOODS_EDGE;
  for (let i = 0; i + 3 < edge.length; i += 2) {
    const ax = edge[i];
    const az = edge[i + 1];
    const bx = edge[i + 2];
    const bz = edge[i + 3];
    const length = Math.hypot(bx - ax, bz - az);
    const yaw = yawAlong(ax, az, bx, bz);
    const dx = (bx - ax) / length;
    const dz = (bz - az) / length;
    // Which side is out: the side away from the play area.
    let nx = -dz;
    let nz = dx;
    const mx = (ax + bx) / 2;
    const mz = (az + bz) / 2;
    if (insidePlay(mx + nx * 2, mz + nz * 2)) {
      nx = -nx;
      nz = -nz;
    }
    // The solid line, cut into short pieces so each sits in only a few collision cells.
    const pieces = Math.max(1, Math.ceil(length / 9));
    for (let p = 0; p < pieces; p += 1) {
      const t = (p + 0.5) / pieces;
      rect(ax + (bx - ax) * t, az + (bz - az) * t, length / pieces / 2 + 0.35, 0.5, yaw);
    }
    // The thicket on it: trunks shoulder to shoulder just outside, rocks on the line, brush on the inside.
    for (let along = 0; along < length; along += 1.9 + random() * 0.8) {
      const px = ax + dx * along;
      const pz = az + dz * along;
      const out = 0.6 + random() * 2.6;
      const [node] = pickDeepTree(random);
      forest(node, px + nx * out, pz + nz * out, random() * 6.28, treeScale(node, random) * 1.05);
      if (random() < 0.5) {
        const out2 = 3.6 + random() * 3;
        const [second] = pickDeepTree(random);
        forest(second, px + nx * out2 + dx, pz + nz * out2 + dz, random() * 6.28, treeScale(second, random));
      }
      const roll = random();
      if (roll < 0.22) forest(random() > 0.5 ? 'boulder_b' : 'boulder_a', px + nx * 0.3, pz + nz * 0.3, random() * 6.28, 0.7 + random() * 0.5);
      else if (roll < 0.34) forest('rock_spire', px + nx * 0.4, pz + nz * 0.4, random() * 6.28, 0.7 + random() * 0.4, { y: -0.8 });
      else if (roll < 0.42) forest('log_pile', px, pz, yaw + (random() - 0.5) * 0.4, 1.2 + random() * 0.4);
      // Brush on the near side hides where the trunks meet the ground.
      const inside = 0.9 + random() * 1.3;
      const brush = random();
      const node2 = brush < 0.4 ? 'bush_a' : brush < 0.62 ? 'bush_tall' : brush < 0.86 ? 'fern_psx' : 'fern_a';
      forest(node2, px - nx * inside, pz - nz * inside, random() * 6.28, 1.1 + random() * 0.7);
      if (random() < 0.3) forest('bush_a', px + nx * 0.2, pz + nz * 0.2, random() * 6.28, 1.3 + random() * 0.6);
    }
  }
}

/* ---------- Structures from the layout ---------- */

function buildStructure(st, index, random) {
  const { kind, x, z, yaw, scale: s } = st;
  const at = (u, w) => local(x, z, yaw, u, w);
  switch (kind) {
    case 'pillarRing': {
      // Ten places round the ring; the two either side of the front are empty, so the way out is open.
      for (let i = 0; i < 10; i += 1) {
        const a = ((i + 0.5) / 10) * Math.PI * 2;
        if (i === 0 || i === 9) continue;
        const p = at(Math.sin(a) * 15 * s, Math.cos(a) * 15 * s);
        if (i % 3 === 2) pillar('pillar_stump', p.x, p.z, 1.25 * s, 0.42 * 1.35);
        else pillar('pillar_round', p.x, p.z, 1.35 * s, 0.42);
        if (i % 3 === 0) {
          // Torn banners on the inside face, looking in at the grace.
          const inYaw = Math.atan2(x - p.x, z - p.z);
          const b = local(p.x, p.z, inYaw, 0, 0.72);
          castle(i % 2 ? 'banner_torn_gold' : 'banner_torn_crimson', b.x, b.z, inYaw, 0.95, { y: 1.8 });
        }
        if (i % 3 === 2) castle('rubble_small', p.x + Math.sin(a) * 1.4, p.z + Math.cos(a) * 1.4, a * 2, 0.8);
      }
      reserve(x, z, 16 * s);
      break;
    }
    case 'arch': {
      castle('arch_gothic', x, z, yaw, s);
      for (const side of [-1, 1]) {
        const p = at(side * 2.05 * s, 0);
        circle(p.x, p.z, 0.42 * s);
      }
      reserve(x, z, 5 * s);
      break;
    }
    case 'brokenArch': {
      castle('wall_arch_broken', x, z, yaw, s);
      for (const side of [-1, 1]) {
        const p = at(side * 2.59 * s, 0);
        rect(p.x, p.z, 0.41 * s, WALL_HALF_DEPTH * s + 0.05, yaw);
        const r = at(side * (2.59 * s + 2.2), side * 1.2);
        castle('rubble_small', r.x, r.z, yaw + side, 0.9 + random() * 0.3);
      }
      reserve(x, z, 6 * s);
      break;
    }
    case 'statue': {
      // Rearing stags at the spawn; hounds guarding the gate.
      const node = z < -60 ? 'statue_hound' : 'statue_stag';
      castle('floor_diamond', x, z, yaw, 1.05 * s);
      castle(node, x, z, yaw, s, { y: 0.17 * s });
      rect(x, z, 1.1 * s, 1.1 * s, yaw);
      reserve(x, z, 3 * s);
      break;
    }
    case 'fallenStatue': {
      const node = index % 2 ? 'statue_hound' : 'statue_stag';
      const length = (node === 'statue_stag' ? 5.56 : 4.5) * s;
      // Tipped toward its own +X, so it lies along its right hand with its plinth end at (x, z).
      castle(node, x, z, yaw, s, { y: 0.55 * s, tilt: 1.45 });
      const mid = at(length / 2, 0);
      rect(mid.x, mid.z, length / 2, 0.85 * s, yaw);
      castle('floor_diamond', x - Math.cos(yaw) * 0.6, z + Math.sin(yaw) * 0.6, yaw + 0.3, 0.9 * s, { y: -0.06 });
      const r1 = at(-1.6 * s, 1.4 * s);
      castle('rubble_small', r1.x, r1.z, yaw + 1, 0.9 * s);
      const r2 = at(length + 0.8, -1.2 * s);
      castle('rocks_small', r2.x, r2.z, yaw + 2, 0.9 * s);
      const r3 = at(length * 0.4, 1.6 * s);
      castle('rocks_small', r3.x, r3.z, yaw + 3, 0.7 * s);
      reserve(mid.x, mid.z, length / 2 + 2.5);
      break;
    }
    case 'obelisk': {
      relic('obelisk', x, z, yaw, s);
      circle(x, z, 0.9 * s);
      // A few small stones fallen from its tip, and grass grown up round its foot.
      for (let i = 0; i < 3; i += 1) {
        const a = random() * 6.28;
        forest('rock_small', x + Math.cos(a) * (1.6 + random()), z + Math.sin(a) * (1.6 + random()), random() * 6.28, 1 + random());
      }
      reserve(x, z, 2.5 * s);
      break;
    }
    case 'monolith': {
      relic('monolith', x, z, yaw, s);
      rect(x, z, 1.0 * s, 0.45 * s, yaw);
      const c = at(-1.3 * s, 0.9);
      castle('rocks_small', c.x, c.z, yaw, 0.6);
      reserve(x, z, 3 * s);
      break;
    }
    case 'fallenMonolith': {
      relic('fallenMonolith', x, z, yaw, s);
      rect(x, z, 2.2 * s, 0.6 * s, yaw);
      const r = at(2.6 * s, 0.8);
      castle('rubble_small', r.x, r.z, yaw + 1.3, 0.7);
      reserve(x, z, 4 * s);
      break;
    }
    case 'runeCircle': {
      relic('runeDisc', x, z, yaw, s);
      for (let i = 0; i < 6; i += 1) {
        const a = (i / 6) * Math.PI * 2;
        const p = at(Math.sin(a) * 5.6 * s, Math.cos(a) * 5.6 * s);
        if (i % 2 === 0) {
          const scale = (0.75 + random() * 0.25) * Math.max(0.8, s);
          forest('rock_spire', p.x, p.z, a * 3 + random(), scale, { y: -0.6 * scale });
          circle(p.x, p.z, 0.8 * scale);
        } else {
          pillar('pillar_stump', p.x, p.z, 1.15 * Math.max(0.8, s), 0.42 * 1.25);
          props('candles', p.x + Math.sin(a) * 0.9, p.z + Math.cos(a) * 0.9, a, 0.9);
        }
      }
      reserve(x, z, 6.5 * s);
      break;
    }
    case 'camp': {
      props('bonfire', x, z, yaw, 1.2);
      circle(x, z, 0.9);
      fire(x, 0.35, z, 0.55);
      for (let i = 0; i < 3; i += 1) {
        const a = yaw + 0.5 + (i / 3) * Math.PI * 2;
        const lx = x + Math.cos(a) * 2.4;
        const lz = z + Math.sin(a) * 2.4;
        // A log's origin is at one end, so this lays each one across its seat.
        forest('log_a', lx - Math.sin(a) * 0.9, lz + Math.cos(a) * 0.9, Math.atan2(Math.cos(a), Math.sin(a)) + Math.PI, 1.05);
      }
      const crates = at(3.4, 2.6);
      props('crate_stack', crates.x, crates.z, yaw + 0.3, 1);
      rect(crates.x, crates.z, 0.95, 0.6, yaw + 0.3);
      for (const [u, w] of [[4.3, 0.6], [3.6, -0.5]]) {
        const b = at(u, w);
        props('barrel', b.x, b.z, random() * 6.28, 1);
        circle(b.x, b.z, 0.42);
      }
      const stand = at(-1.2, 3.6);
      props('weapon_stand', stand.x, stand.z, yaw + Math.PI, 1.1);
      const pot = at(1.4, -3.2);
      props('pot_a', pot.x, pot.z, 0, 1);
      props('pot_broken', pot.x + 0.7, pot.z + 0.3, 1, 1);
      reserve(x, z, 6);
      break;
    }
    case 'lantern': {
      castle('pillar_stump', x, z, x + z, 0.5);
      props('torch_iron', x, z, yaw, 1.4, { y: 1.36 });
      circle(x, z, 0.3);
      fire(x, 2.4, z, 0.32);
      reserve(x, z, 1.5);
      break;
    }
    case 'brazier': {
      const scale = 1.25 * s;
      props('brazier_unlit', x, z, yaw, scale);
      circle(x, z, 0.4 * s);
      fire(x, 1.6 * scale, z, 0.6 * s);
      reserve(x, z, 1.5);
      break;
    }
    case 'graves': {
      // Two crooked rows of old headstones with candles and a skull, facing the front.
      const stones = KIT
        ? [[-3.0, 0, 'gravestone', 0.5], [-0.6, 0.2, 'grave_A', 0.7], [1.6, -0.1, 'gravemarker_A', 0.3], [3.6, 0.3, 'grave_A_destroyed', 0.7],
          [-2.2, -2.8, 'gravemarker_B', 0.3], [0.3, -2.9, 'gravestone', 0.5], [2.5, -2.6, 'gravemarker_A', 0.3]]
        : [[-2.6, 0.4, '', 0.4], [-0.9, 0, '', 0.4], [0.9, 0.3, '', 0.4], [2.6, -0.1, '', 0.4], [-1.8, -2.4, '', 0.4], [0.1, -2.6, '', 0.4], [1.9, -2.3, '', 0.4]];
      for (const [u, w, node, radius] of stones) {
        const p = at(u * s, w * s);
        const tilt = (random() - 0.5) * 0.3;
        if (node) prop('kit', node, p.x, p.z, yaw + tilt, s);
        else castle('pillar_stump', p.x, p.z, yaw + tilt, 0.42 * s);
        circle(p.x, p.z, radius * s);
      }
      const c1 = at(-1.8 * s, 1.1);
      props('candles', c1.x, c1.z, yaw, 1);
      const c2 = at(2.6 * s, -1.2);
      props('candles', c2.x, c2.z, yaw + 1, 0.9);
      const sk = at(0.6, 1.3);
      props('skull', sk.x, sk.z, yaw + 0.4, 1.4);
      if (KIT) {
        const l = at(-4.4 * s, -1.4);
        prop('kit', 'lantern_standing', l.x, l.z, yaw, 1.3);
        fire(l.x, 0.95, l.z, 0.16);
        for (const [u, w] of [[-4.6, -3.6], [4.8, -3.2]]) {
          const f = at(u * s, w * s);
          prop('kit', 'fence_pillar_broken', f.x, f.z, yaw + u, 1.2);
        }
      }
      reserve(x, z, 5.5 * s);
      break;
    }
    case 'tower': {
      castle('tower_round', x, z, yaw, s);
      circle(x, z, 3.9 * s);
      // The second course has mostly come down: rubble round the foot and one stretch of wall still standing.
      for (let i = 0; i < 5; i += 1) {
        const a = yaw + i * 1.3 + random() * 0.4;
        const r = 5.2 * s + random() * 1.5;
        castle(i % 2 ? 'rubble_small' : 'rocks_large', x + Math.cos(a) * r, z + Math.sin(a) * r, random() * 6.28, 0.9 + random() * 0.4);
      }
      const w = at(-6.2 * s, 2.2 * s);
      castle('wall_ruin', w.x, w.z, yaw + 0.35, 0.9 * s);
      rect(w.x, w.z, 2.7 * s, 0.3, yaw + 0.35);
      castle('banner_torn_gold', ...Object.values(at(0, 4.3 * s)), yaw, 1.3, { y: 3.2 });
      reserve(x, z, 7 * s);
      break;
    }
    case 'ruinWall': {
      castle(index % 3 === 0 ? 'wall_ruin_low' : 'wall_ruin', x, z, yaw, s);
      rect(x, z, 3 * s, 0.3, yaw);
      const r = at(2.4 * s, 1.3);
      castle('rubble_small', r.x, r.z, yaw + 2, 0.8);
      reserve(x, z, 4.5 * s);
      break;
    }
    case 'shrine': {
      const archScale = 0.8 * s;
      castle('arch_round', x, z, yaw, archScale);
      for (const side of [-1, 1]) {
        const p = at(side * 1.95 * archScale, 0);
        circle(p.x, p.z, 0.4 * archScale);
      }
      const c1 = at(-0.7 * s, 0.2);
      props('candles', c1.x, c1.z, yaw, 1);
      const c2 = at(0.8 * s, -0.1);
      props('candles', c2.x, c2.z, yaw + 2, 0.85);
      const sk = at(0, 0.5);
      props('skull', sk.x, sk.z, yaw, 1.5);
      const stand = at(2.9 * s, 0.6);
      props('candle_stand', stand.x, stand.z, yaw, 1.1);
      circle(stand.x, stand.z, 0.35);
      fire(stand.x, 1.88, stand.z, 0.22);
      reserve(x, z, 4);
      break;
    }
    case 'cart': {
      props('cart', x, z, yaw, s);
      rect(x, z, 1.6 * s, 1.3 * s, yaw);
      const c = at(2.6 * s, -0.4);
      props('crate_stack', c.x, c.z, yaw + 0.4, 1);
      rect(c.x, c.z, 0.95, 0.6, yaw + 0.4);
      const b = at(-2.4 * s, 0.6);
      props('barrel', b.x, b.z, 1, 1);
      circle(b.x, b.z, 0.42);
      reserve(x, z, 3.5 * s);
      break;
    }
    case 'chalkboard': {
      relic('chalkboard', x, z, yaw, s);
      rect(x, z, 7 * s, 0.5, yaw);
      for (const side of [-1, 1]) {
        const p = at(side * 7.35 * s, 0);
        castle('pillar_square', p.x, p.z, yaw, 1.45 * s);
        circle(p.x, p.z, 0.55 * s);
      }
      break;
    }
    default:
      throw new Error(`unknown structure kind ${kind}`);
  }
}

/* ---------- The woods inside the edge ---------- */

function woods(random) {
  // Every structure's surroundings, the paths, the clearings and the arena stay open.
  const roadClear = (x, z) => distToRoad(x, z) > L.ROAD_CLEAR && !(z < -84 && Math.abs(x) < 16);
  const treeSpot = (x, z) =>
    insidePlay(x, z) &&
    distToEdge(x, z) > 2.4 &&
    fromArena(x, z) > L.ARENA.wallRadius + 4 &&
    !inClearing(x, z, 1.5) &&
    roadClear(x, z) &&
    distToTrail(x, z) > L.TRAIL_CLEAR &&
    !isReserved(x, z, 1.2) &&
    !hitsCollider(x, z, 2.2);
  const { minX, maxX, minZ, maxZ } = L.BOUNDS;
  // Thicker in patches, thinner in others, so the woods have glades and dark stands.
  const patch = (x, z) => 0.5 + 0.5 * Math.sin(x * 0.07 + Math.sin(z * 0.05) * 2.4) * Math.sin(z * 0.061 - x * 0.02 + 1.1);
  const points = poisson(random, minX, maxX, minZ, maxZ, 6.1, 30000, (x, z) => random() < 0.55 + 0.45 * patch(x, z) && treeSpot(x, z));
  const trees = [];
  for (const { x, z } of points) {
    const [node, radius] = pickWoodTree(random);
    const scale = treeScale(node, random);
    forest(node, x, z, random() * 6.28, scale);
    circle(x, z, radius * scale);
    trees.push({ x, z, trunk: radius * scale });
  }
  console.log(`walkable woods: ${trees.length} trees with colliders`);

  // Solid things among the trees: mossy boulders, fallen logs. A few, because colliders are counted.
  const near = (pad) => {
    const tree = trees[Math.floor(random() * trees.length)];
    const a = random() * Math.PI * 2;
    const r = 2.6 + random() * 2.5;
    const x = tree.x + Math.cos(a) * r;
    const z = tree.z + Math.sin(a) * r;
    if (!treeSpot(x, z) || hitsCollider(x, z, pad + 1.4)) return null;
    return { x, z };
  };
  let boulders = 0;
  for (let tries = 0; tries < 600 && boulders < 34; tries += 1) {
    const roll = random();
    const node = roll < 0.35 ? 'boulder_a' : roll < 0.7 ? 'boulder_b' : roll < 0.85 ? 'boulder_c' : 'rock_slab';
    const scale = 0.55 + random() * 0.55;
    const radius = { boulder_a: 1.55, boulder_b: 1.3, boulder_c: 2.1, rock_slab: 0.95 }[node] * scale;
    const spot = near(radius);
    if (!spot) continue;
    forest(node, spot.x, spot.z, random() * 6.28, scale);
    circle(spot.x, spot.z, radius);
    boulders += 1;
  }
  let logs = 0;
  for (let tries = 0; tries < 400 && logs < 16; tries += 1) {
    const scale = 1.4 + random() * 0.9;
    const node = random() > 0.5 ? 'log_a' : 'log_b';
    const length = (node === 'log_a' ? 1.9 : 1.8) * scale;
    const spot = near(length / 2);
    if (!spot) continue;
    const yaw = random() * 6.28;
    // A log's origin is its end, so it is placed back by half its length to centre it on the spot.
    forest(node, spot.x - (Math.cos(yaw) * length) / 2, spot.z + (Math.sin(yaw) * length) / 2, yaw, scale);
    rect(spot.x, spot.z, length / 2, 0.33 * scale, yaw);
    logs += 1;
  }
  console.log(`woods: ${boulders} boulders, ${logs} logs`);

  // Undergrowth with no colliders: ferns and bushes at the trees' feet, mushrooms, stumps and grass.
  const open = (x, z) => insidePlay(x, z) && fromArena(x, z) > L.ARENA.wallRadius + 1 && distToRoad(x, z) > 3.4 && distToTrail(x, z) > 1.6 && !isReserved(x, z, -0.5);
  let plants = 0;
  const plant = (node, x, z, min, max) => {
    if (!open(x, z)) return;
    forest(node, x, z, random() * 6.28, min + random() * (max - min));
    plants += 1;
  };
  const drift = (node, cx, cz, count, spread, min, max, inner = 0) => {
    for (let i = 0; i < count; i += 1) {
      const a = random() * Math.PI * 2;
      const r = inner + spread * Math.pow(random(), 0.8);
      plant(node, cx + Math.cos(a) * r, cz + Math.sin(a) * r, min, max);
    }
  };
  for (const tree of trees) {
    if (random() < 0.4) drift('fern_psx', tree.x, tree.z, 1 + Math.floor(random() * 3), 3, 1, 1.8, tree.trunk + 0.3);
    if (random() < 0.3) drift('bush_a', tree.x, tree.z, 1, 2.4, 0.9, 1.6, tree.trunk + 1.4);
    if (random() < 0.22) drift('mushroom_a', tree.x, tree.z, 1 + Math.floor(random() * 2), 0.4, 1, 1.7, tree.trunk + 0.1);
    if (random() < 0.06) drift('mushroom_shelf', tree.x, tree.z, 1, 0.2, 1.2, 1.8, tree.trunk);
  }
  for (let i = 0; i < 40; i += 1) {
    const tree = trees[Math.floor(random() * trees.length)];
    const a = random() * 6.28;
    plant(random() > 0.5 ? 'stump_a' : 'stump_c', tree.x + Math.cos(a) * 3.5, tree.z + Math.sin(a) * 3.5, 0.9, 1.5);
  }
  // Grass in the clearings, thick at their rims where it meets the trees, and along the road's verges.
  for (const c of L.CLEARINGS) {
    const count = Math.round(c.radius * 6);
    for (let i = 0; i < count; i += 1) {
      const a = random() * Math.PI * 2;
      const r = c.radius * (0.35 + 0.75 * Math.pow(random(), 0.6));
      const x = c.x + Math.cos(a) * r;
      const z = c.z + Math.sin(a) * r;
      if (c.name === 'spawn' && Math.hypot(x - c.x, z - c.z) < 9) continue;
      if (hitsCollider(x, z, 0.3)) continue;
      const roll = random();
      plant(roll < 0.4 ? 'grass_tall' : roll < 0.8 ? 'grass_short' : roll < 0.92 ? 'grass_wispy' : 'fern_a', x, z, 0.9, 1.6);
    }
  }
  for (let z = 88; z > -80; z -= 1.6) {
    for (const side of [-1, 1]) {
      if (random() < 0.45) continue;
      const x = side * (3.5 + random() * 2.2);
      plant(random() < 0.6 ? 'grass_short' : 'grass_tall', x, z + random(), 0.8, 1.4);
    }
  }
  for (let i = 0; i < 160; i += 1) {
    const x = minX + random() * (maxX - minX);
    const z = minZ + random() * (maxZ - minZ);
    const roll = random();
    plant(roll < 0.5 ? 'fern_psx' : roll < 0.75 ? 'grass_wispy' : 'rock_small', x, z, 0.8, 1.6);
  }
  console.log(`woods undergrowth: ${plants} plants`);
  return trees;
}

/* ---------- Past the edge: endless woods on rising ground ---------- */

function deepWoods(random) {
  // About 60 m out from the play area, all round; world.ts stands these on the land as it rises.
  const accept = (x, z) => {
    const d = outside(x, z);
    if (d < 3.4 || d > 62) return false;
    // Thinning a little toward the far edge, where the fog has them anyway.
    return random() < 1 - 0.45 * smooth(30, 62, d);
  };
  const points = poisson(random, -150, 150, -232, 186, 7.1, 26000, accept);
  for (const { x, z } of points) {
    const [node] = pickDeepTree(random);
    forest(node, x, z, random() * 6.28, treeScale(node, random) * 1.08);
  }
  // A thin understorey near the edge, where the player can see it.
  let shrubs = 0;
  for (let i = 0; i < 900 && shrubs < 220; i += 1) {
    const x = -110 + random() * 220;
    const z = -205 + random() * 365;
    const d = outside(x, z);
    if (d < 1.5 || d > 14) continue;
    const roll = random();
    forest(roll < 0.45 ? 'bush_a' : roll < 0.75 ? 'fern_psx' : roll < 0.88 ? 'bush_tall' : 'boulder_b', x, z, random() * 6.28, 1 + random() * 0.6);
    shrubs += 1;
  }
  console.log(`deep woods: ${points.length} trees and ${shrubs} shrubs, no colliders`);

  // Big soft hills further out, so the horizon rolls instead of stopping.
  for (const [x, z, rx, rz, height, yaw] of [
    [-150, -60, 40, 70, 26, 0.1],
    [150, -40, 44, 72, 24, -0.2],
    [-140, 120, 50, 40, 22, 0.5],
    [140, 120, 46, 42, 20, -0.4],
    [0, 230, 90, 36, 24, 0.05],
    [-110, -230, 60, 44, 30, 0.3],
    [110, -236, 64, 46, 32, -0.3],
    [0, -280, 80, 40, 36, 0],
  ]) {
    addHill(x, z, rx, rz, height, yaw);
  }
}

/* ---------- Generate ---------- */

/** True when the optional world kit (tools/build-world-kit.py) has been built. */
const KIT = process.env.WORLD_KIT !== '0' && (await import('node:fs')).existsSync(
  path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'client', 'public', 'models', 'world', 'kit.glb'),
);

arena(makeRandom(4041));
woodsEdge(makeRandom(5151));
L.STRUCTURES.forEach((structure, index) => buildStructure(structure, index, makeRandom(7000 + index * 31)));
woods(makeRandom(6061));
deepWoods(makeRandom(8081));

const MAP = {
  version: L.LAYOUT_MAP_VERSION,
  bounds: L.BOUNDS,
  spawn: L.SPAWN,
  colliders,
  camps: L.CAMPS,
  chests: L.CHESTS,
  graces: L.GRACES,
  zones: L.ZONES,
  road: [...L.ROAD],
  trails: L.TRAILS.map((line) => [...line]),
  fires,
  spires,
  hills,
  relics,
  props: [...batches.values()],
};

const lines = (list) => list.map((item) => `    ${JSON.stringify(item)},`).join('\n');
const text = `/** Generated by tools/build-map.mjs from shared/layout.ts. Do not edit by hand. */
import type { MapData } from './mapTypes.js';

export const MAP: MapData = {
  version: ${MAP.version},
  bounds: ${JSON.stringify(MAP.bounds)},
  spawn: ${JSON.stringify(MAP.spawn)},
  colliders: [
${lines(MAP.colliders)}
  ],
  camps: [
${lines(MAP.camps)}
  ],
  chests: [
${lines(MAP.chests)}
  ],
  graces: [
${lines(MAP.graces)}
  ],
  zones: [
${lines(MAP.zones)}
  ],
  road: ${JSON.stringify(MAP.road)},
  trails: ${JSON.stringify(MAP.trails)},
  fires: ${JSON.stringify(MAP.fires)},
  spires: ${JSON.stringify(MAP.spires)},
  hills: ${JSON.stringify(MAP.hills)},
  relics: [
${lines(MAP.relics)}
  ],
  props: [
${lines(MAP.props)}
  ],
};
`;
writeFileSync(OUT, text);
const instances = MAP.props.reduce((sum, batch) => sum + batch.items.length / 4, 0);
console.log(
  `wrote ${OUT}: ${(text.length / 1024).toFixed(0)} KB, ${colliders.length} colliders, ${instances} props in ${MAP.props.length} batches, ` +
    `${fires.length / 4} fires, ${relics.length} relics, ${hills.length / 6} hills, kit ${KIT ? 'on' : 'off'}`,
);
