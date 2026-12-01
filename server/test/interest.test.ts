import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PlayerInterest, PLAYER_ENTER_RADIUS, PLAYER_LEAVE_RADIUS } from '../src/app/playerInterest.js';
import { World } from '../src/app/combat.js';
import { CLASSES, DEFAULT_APPEARANCE } from '../../shared/classes.js';
import { packSnapshot, type ServerMessage } from '../../shared/protocol.js';

test('spatial grid agrees with a distance scan, including negative cells and radius boundaries', () => {
  const grid = new PlayerInterest<{ id: number; state: { x: number; z: number } }>();
  const players = Array.from({ length: 400 }, (_, id) => ({ id, state: { x: (id % 20 - 10) * 31, z: (Math.floor(id / 20) - 10) * 31 } }));
  grid.rebuild(players);
  for (const viewer of players) {
    const actual = grid.nearby(viewer, new Map()).map((p) => p.id).sort((a, b) => a - b);
    const expected = players.filter((p) => Math.hypot(p.state.x - viewer.state.x, p.state.z - viewer.state.z) <= PLAYER_ENTER_RADIUS).map((p) => p.id);
    assert.deepEqual(actual, expected);
  }
});

function setup() {
  const sent: Array<{ to: number; message: ServerMessage }> = [];
  const world = new World({
    send: (p, message) => { sent.push({ to: p.id, message }); }, credit: () => {},
    openChest: async () => true, unlock: async () => true, discoverGrace: async () => {},
    saveRespawn: async () => {}, upgradeStat: async () => true,
  }, { spawn: { x: 0, z: 0, radius: 1 }, camps: [], chests: [], graces: [] });
  const add = (x: number, z = 0) => {
    const p = world.addPlayer({ userId: `test-${world.players.length}`, slot: 1,
      info: { id: 0, username: `Tester${world.players.length}`, avatarUrl: null, classId: CLASSES[0].id,
        appearance: { ...DEFAULT_APPEARANCE }, level: 1, stats: { ...CLASSES[0].baseStats } },
      dust: 0, enemies: 0, animals: 0, chests: [], graces: [], respawnGrace: null, achievements: [] });
    p.state.x = x; p.state.z = z; return p;
  };
  const snapshot = (p: ReturnType<typeof add>) => {
    world.beginSnapshots();
    return JSON.parse(world.snapshotFor(p)) as Extract<ServerMessage, { t: 's' }>;
  };
  return { world, sent, add, snapshot };
}

test('welcome and snapshots exclude distant players but always include self and own acknowledgement', () => {
  const { world, add, snapshot } = setup();
  const a = add(0), near = add(50), far = add(250);
  a.lastSeq = 42;
  assert.deepEqual(world.initialVisiblePlayers(a).map((p) => p.id), [a.id, near.id]);
  const s = snapshot(a);
  assert.equal(s.a, 42);
  assert.deepEqual(s.p.map((p) => p[0]), [a.id, near.id]);
  assert.equal(world.players.includes(far), true, 'filtering never removes players from the world');
});

test('enter, hysteresis, exit, reentry and disconnect send exactly the required transitions', () => {
  const { world, sent, add, snapshot } = setup();
  const a = add(0), b = add(PLAYER_ENTER_RADIUS + 1);
  world.initialVisiblePlayers(a);
  snapshot(a); assert.equal(sent.length, 0);
  b.state.x = PLAYER_ENTER_RADIUS;
  assert.equal(snapshot(a).p.length, 2);
  assert.deepEqual(sent.map((s) => s.message.t), ['join']);
  b.state.x = PLAYER_LEAVE_RADIUS;
  assert.equal(snapshot(a).p.length, 2);
  assert.equal(sent.length, 1);
  b.state.x += 1;
  assert.equal(snapshot(a).p.length, 1);
  assert.equal(sent.at(-1)?.message.t, 'leave');
  b.state.x = 110; snapshot(a); assert.equal(sent.length, 2);
  b.info.level = 7;
  b.state.x = 50; snapshot(a);
  const joined = sent.at(-1)!.message;
  assert.ok(joined.t === 'join'); assert.equal(joined.player.level, 7);
  world.removePlayer(b); snapshot(a); snapshot(a);
  assert.deepEqual(sent.map((s) => s.message.t), ['join', 'leave', 'join', 'leave']);
});

test('teleporting the viewer changes its neighborhood, and skipped sends retain transitions', () => {
  const { world, sent, add, snapshot } = setup();
  const a = add(0), b = add(30), c = add(300);
  world.initialVisiblePlayers(a);
  a.state.x = 280;
  world.beginSnapshots(); // Simulate a skipped network send: no visibility state is advanced.
  assert.deepEqual(snapshot(a).p.map((p) => p[0]), [a.id, c.id]);
  assert.deepEqual(sent.map((s) => s.message.t), ['join', 'leave']);
  assert.deepEqual(sent[1].message, { t: 'leave', id: b.id });
});

test('dense boss groups remain visible; spread-out players reduce movement payload', () => {
  const { world, add, snapshot } = setup();
  const a = add(0);
  for (let i = 0; i < 49; i++) add(Math.cos(i) * 24, Math.sin(i) * 24);
  assert.equal(snapshot(a).p.length, 50);
  for (let i = 1; i < world.players.length; i++) world.players[i].state.x = 300 + i * 20;
  const filtered = snapshot(a).p;
  const unfiltered = world.players.map((p) => packSnapshot(p.id, p.state));
  const reduction = 1 - JSON.stringify(filtered).length / JSON.stringify(unfiltered).length;
  assert.equal(filtered.length, 1);
  assert.ok(reduction > 0.95);
  console.log(`Spread-out 50-player movement payload reduced by ${(reduction * 100).toFixed(1)}%; dense arena includes all 50.`);
});
