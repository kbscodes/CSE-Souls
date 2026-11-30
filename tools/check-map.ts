/**
 * Checks the generated map against the same collision code the game uses: that no important spot is inside a
 * wall, that a player can walk from the spawn to every one of them, that nothing outside the woods or behind the
 * arena can be reached, and that the arena, its gate and the walk through the mist stay open.
 *
 * Run: client/node_modules/.bin/esbuild tools/check-map.ts --bundle --platform=node --format=esm --outfile=/tmp/x.mjs && node /tmp/x.mjs
 */
import { collide } from '../shared/collision.js';
import { GRACE_SEATS, graceSeat } from '../shared/graces.js';
import * as L from '../shared/layout.js';
import { MAP } from '../shared/mapData.js';
import { PLAYER_RADIUS } from '../shared/sim.js';

const { bounds } = MAP;
const STEP = 0.5;
const columns = Math.floor((bounds.maxX - bounds.minX) / STEP) + 1;
const rows = Math.floor((bounds.maxZ - bounds.minZ) / STEP) + 1;
let failures = 0;
const fail = (message: string) => {
  console.log(message);
  failures += 1;
};

function isFree(x: number, z: number, radius: number): boolean {
  const probe = { x, z };
  collide(probe, radius);
  return probe.x === x && probe.z === z;
}

/** Everything reachable from the start by stepping between open grid points. */
function flood(radius: number, startX: number, startZ: number): Uint8Array {
  const free = new Uint8Array(columns * rows);
  for (let row = 0; row < rows; row += 1) {
    for (let column = 0; column < columns; column += 1) {
      free[row * columns + column] = isFree(bounds.minX + column * STEP, bounds.minZ + row * STEP, radius) ? 1 : 0;
    }
  }
  const seen = new Uint8Array(columns * rows);
  const queue = new Int32Array(columns * rows);
  let head = 0;
  let tail = 0;
  const start = Math.round((startZ - bounds.minZ) / STEP) * columns + Math.round((startX - bounds.minX) / STEP);
  if (!free[start]) throw new Error('the start is inside a collider');
  seen[start] = 1;
  queue[tail++] = start;
  const steps = [1, -1, columns, -columns];
  while (head < tail) {
    const at = queue[head++];
    for (const step of steps) {
      const next = at + step;
      if (next < 0 || next >= free.length || seen[next] || !free[next]) continue;
      if ((step === 1 || step === -1) && Math.floor(next / columns) !== Math.floor(at / columns)) continue;
      seen[next] = 1;
      queue[tail++] = next;
    }
  }
  return seen;
}

function reachedNear(seen: Uint8Array, x: number, z: number, within: number): boolean {
  const reach = Math.ceil(within / STEP);
  const row = Math.round((z - bounds.minZ) / STEP);
  const column = Math.round((x - bounds.minX) / STEP);
  for (let dz = -reach; dz <= reach; dz += 1) {
    for (let dx = -reach; dx <= reach; dx += 1) {
      if (dx * dx + dz * dz > reach * reach) continue;
      const r = row + dz;
      const c = column + dx;
      if (r < 0 || r >= rows || c < 0 || c >= columns) continue;
      if (seen[r * columns + c]) return true;
    }
  }
  return false;
}

/** Distance from a point to the nearest edge of a collider: negative inside it. */
function distanceTo(collider: (typeof MAP.colliders)[number], x: number, z: number): number {
  const dx = x - collider.x;
  const dz = z - collider.z;
  if (collider.t === 'c') return Math.hypot(dx, dz) - collider.r;
  const outX = Math.abs(dx * collider.cos - dz * collider.sin) - collider.hw;
  const outZ = Math.abs(dx * collider.sin + dz * collider.cos) - collider.hd;
  return Math.hypot(Math.max(0, outX), Math.max(0, outZ)) + Math.min(0, Math.max(outX, outZ));
}

/* ---------- The layout's data is copied through unchanged ---------- */

const same = (name: string, a: unknown, b: unknown) => {
  if (JSON.stringify(a) !== JSON.stringify(b)) fail(`${name} DIFFERS FROM shared/layout.ts`);
};
if (MAP.version !== L.LAYOUT_MAP_VERSION || MAP.version !== 4) fail(`MAP.version is ${MAP.version}, expected 4`);
same('bounds', MAP.bounds, L.BOUNDS);
same('spawn', MAP.spawn, L.SPAWN);
same('graces', MAP.graces, L.GRACES);
same('chests', MAP.chests, L.CHESTS);
same('camps', MAP.camps, L.CAMPS);
same('zones', MAP.zones, L.ZONES);
same('road', MAP.road, L.ROAD);
same('trails', MAP.trails, L.TRAILS);
if (!MAP.graces.some((grace) => grace.id === L.BOSS_GRACE_ID && grace.boss)) fail('THE BOSS GRACE IS NOT MARKED boss: true');
if (MAP.colliders.length > 900) fail(`TOO MANY COLLIDERS: ${MAP.colliders.length} (at most 900)`);
const hills = MAP.hills ?? [];
if (hills.length % 6 !== 0) fail('HILLS ARE NOT PACKED IN SIXES');
if ((MAP.fires ?? []).length % 4 !== 0) fail('FIRES ARE NOT PACKED IN FOURS');
const relicKinds = new Set(['obelisk', 'monolith', 'fallenMonolith', 'runeDisc', 'chalkboard']);
for (const relic of MAP.relics ?? []) if (!relicKinds.has(relic.kind)) fail(`UNKNOWN RELIC ${relic.kind}`);
const expectedRelics = L.STRUCTURES.filter((s) => ['obelisk', 'monolith', 'fallenMonolith', 'runeCircle', 'chalkboard'].includes(s.kind)).length;
if ((MAP.relics ?? []).length !== expectedRelics) fail(`RELICS: ${(MAP.relics ?? []).length}, expected ${expectedRelics}`);

/* ---------- Everything that matters can be stood on and reached ---------- */

interface Spot {
  name: string;
  x: number;
  z: number;
}
const spots: Spot[] = [
  { name: 'spawn', x: MAP.spawn.x, z: MAP.spawn.z },
  ...MAP.chests.map((chest) => ({ name: `chest ${chest.id}`, x: chest.x, z: chest.z })),
  ...MAP.graces.map((grace) => ({ name: `grace ${grace.id}`, x: grace.x, z: grace.z })),
  // Every seat must be open, or a resting player would be pushed out of the circle.
  ...MAP.graces.flatMap((grace) =>
    Array.from({ length: GRACE_SEATS }, (_, seat) => ({ name: `grace ${grace.id} seat ${seat}`, ...graceSeat(grace, seat) })),
  ),
  ...MAP.camps.map((camp, index) => ({ name: `camp ${index} ${camp.kind}`, x: camp.x, z: camp.z })),
  { name: 'arena centre', x: L.ARENA.x, z: L.ARENA.z },
];
// Spawn points scatter across this circle, so the whole of it must be open.
for (let i = 0; i < 16; i += 1) {
  const angle = (i / 16) * Math.PI * 2;
  for (const r of [MAP.spawn.radius * 0.5, MAP.spawn.radius]) {
    spots.push({ name: `spawn ring ${i}`, x: MAP.spawn.x + Math.cos(angle) * r, z: MAP.spawn.z + Math.sin(angle) * r });
  }
}
// Arrivals into a fight land here, spread sideways.
for (let dx = -L.ARENA_ARRIVAL.spread; dx <= L.ARENA_ARRIVAL.spread; dx += 0.5) {
  spots.push({ name: `arena arrival ${dx}`, x: L.ARENA_ARRIVAL.x + dx, z: L.ARENA_ARRIVAL.z });
}

for (const spot of spots) {
  if (!isFree(spot.x, spot.z, PLAYER_RADIUS)) fail(`INSIDE A COLLIDER: ${spot.name} at ${spot.x}, ${spot.z}`);
}

const player = flood(PLAYER_RADIUS, MAP.spawn.x, MAP.spawn.z);
for (const spot of spots) {
  if (!reachedNear(player, spot.x, spot.z, 1.5)) fail(`NOT REACHABLE: ${spot.name} at ${spot.x}, ${spot.z}`);
}

// The biggest walker must also be able to stand at its own camp without being stuck.
for (const camp of MAP.camps) {
  const radius = camp.kind === 'bull' ? 1.2 : camp.kind === 'bull_boss' ? 3.2 : 0.7;
  if (!isFree(camp.x, camp.z, radius)) fail(`CAMP TOO TIGHT: ${camp.kind} at ${camp.x}, ${camp.z}`);
}

/* ---------- Nothing outside the woods or behind the arena ---------- */

for (const [name, x, z] of [
  ['east of the woods', 75, 0],
  ['west of the woods', -75, 0],
  ['behind the arena', 0, -168],
  ['east of the arena', 40, -120],
  ['west of the arena', -40, -120],
  ['south of the spawn', 0, 121],
] as const) {
  if (reachedNear(player, x, z, 1)) fail(`SHOULD BE SHUT, BUT CAN BE REACHED: ${name} at ${x}, ${z}`);
}

/* ---------- The arena, its gate and the walk through the mist ---------- */

const ARENA_CLEAR = 31.5;
for (const collider of MAP.colliders) {
  const d = distanceTo(collider, L.ARENA.x, L.ARENA.z);
  if (d < ARENA_CLEAR) fail(`SOLID INSIDE THE ARENA at ${collider.x}, ${collider.z} (${d.toFixed(2)} m from the centre)`);
}

const gate = L.FOG_GATE;
const gatePoint = (across: number, along: number) => ({
  x: gate.x + gate.nz * across + gate.nx * along,
  z: gate.z - gate.nx * across + gate.nz * along,
});
const solidAt = (x: number, z: number) => MAP.colliders.some((collider) => distanceTo(collider, x, z) < 0);
for (let across = -3.38; across <= 3.38; across += 0.02) {
  const p = gatePoint(across, 0);
  if (solidAt(p.x, p.z)) {
    fail(`SOLID IN THE GATEWAY at ${across.toFixed(2)} across`);
    break;
  }
}
for (const side of [-1, 1]) {
  for (let across = 3.6; across <= 4.4; across += 0.05) {
    const p = gatePoint(side * across, 0);
    if (!solidAt(p.x, p.z)) {
      fail(`THE GATE POST IS MISSING at ${(side * across).toFixed(2)} across`);
      break;
    }
  }
}
let laneBlocked = 0;
for (let z = -94.3; z >= -98.3; z -= 0.1) {
  for (let x = -2.5; x <= 2.5; x += 0.25) if (!isFree(x, z, PLAYER_RADIUS)) laneBlocked += 1;
}
if (laneBlocked > 0) fail(`THE WALK THROUGH THE MIST IS BLOCKED at ${laneBlocked} points`);
else console.log('gate: the walk through the mist is open from z -94.3 to -98.3, x -2.5 to 2.5');

// Walks straight up the road and through the gate in small steps, the way the game moves a player.
const walker = { x: 0, z: 88 };
let deflected = 0;
for (let z = 88; z > -110; z -= 0.1) {
  walker.z = z;
  collide(walker, PLAYER_RADIUS);
  if (Math.abs(walker.x) > 0.001 || Math.abs(walker.z - z) > 0.001) deflected += 1;
  walker.x = 0;
}
if (deflected > 0) fail(`ROAD: the walk from the spawn to the arena was pushed aside ${deflected} times`);
else console.log('road: walked straight from z 88 through the gate to z -110');

/* ---------- The woods are made of the trees that passed the art review ---------- */

const KEPT_TREES = new Set(['tree_gnarled_a', 'tree_gnarled_b', 'tree_gnarled_c', 'tree_snag', 'tree_pine_c', 'tree_twisted_blood']);
let instances = 0;
for (const batch of MAP.props) {
  instances += batch.items.length / 4;
  if (batch.file === 'forest' && batch.node.startsWith('tree_') && !KEPT_TREES.has(batch.node)) fail(`TREE THAT FAILED THE ART REVIEW: ${batch.node}`);
}
if (instances > 3400) fail(`TOO MANY PROPS: ${instances}`);

const reachable = player.reduce((sum, value) => sum + value, 0) * STEP * STEP;
console.log(`${spots.length} spots checked, ${MAP.colliders.length} colliders, ${instances} props, ${Math.round(reachable)} square meters walkable`);
console.log(failures === 0 ? 'PASS' : `FAIL: ${failures} problems`);
process.exitCode = failures === 0 ? 0 : 1;
