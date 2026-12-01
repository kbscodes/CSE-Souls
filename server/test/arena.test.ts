/**
 * CSE Hartloff's arena, run directly against the world with no sockets and no database: who is in the fight, the
 * fog gate, scaling with the number of fighters, the newer moves, the boss grace, rewards and the 60 second return.
 * SPEC.md section 6 lists the rules (R1 to R19) and edge cases these cases follow.
 * Run with `node --import tsx --test test/arena.test.ts`. It needs no running stack.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  ARENA_FIGHT,
  ARENA_FOG,
  canEnterFog,
  FOG_WALK_DISTANCE,
  FOG_WALK_SECONDS,
  FOG_WALK_START,
  isInsideArena,
} from '../../shared/arena.js';
import {
  BOSS_FIGHT,
  BOSS_MOVES,
  bossDamageScale,
  bossMaxHealth,
  bossStanceMax,
  BossMove,
  BossShotForm,
  fireballCount,
  forkOrbCount,
  moveUsable,
  rainMarkCount,
} from '../../shared/boss.js';
import { CLASSES, DEFAULT_APPEARANCE, type ClassId } from '../../shared/classes.js';
import { CREATURE_BY_ID } from '../../shared/creatures.js';
import { findGrace, graceSeat } from '../../shared/graces.js';
import { ARENA, ARENA_ARRIVAL, BOSS_GRACE_FALLBACK_ID, BOSS_GRACE_ID, FOG_GATE, GRACES } from '../../shared/layout.js';
import type { GameEvent, ServerMessage } from '../../shared/protocol.js';
import { RESPAWN_SECONDS } from '../../shared/combat.js';
import { DODGE_SECONDS, isInvulnerable, JUMP_SECONDS, PLAYER_RADIUS, TICK_RATE } from '../../shared/sim.js';
import { MAX_BOSS_SHOTS, World, type ServerInput, type WorldPlayer } from '../src/app/combat.js';
import { MAX_BOSS_MARKS, Mode, type Creature } from '../src/app/creatures.js';

const BOSS_KIND = CREATURE_BY_ID.get('bull_boss')!.kind;
const LECTERN = findGrace(GRACES, BOSS_GRACE_ID)!;
const VIGIL = findGrace(GRACES, BOSS_GRACE_FALLBACK_ID)!;

/** A small, repeatable random, so marks and arrivals spread out the same way every run. */
function seeded(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

interface Arena {
  world: World;
  boss: Creature;
  sent: Array<{ player: WorldPlayer; message: ServerMessage }>;
  credits: Array<{ player: WorldPlayer; delta: Record<string, number | undefined> }>;
  discovered: Array<{ player: WorldPlayer; id: number }>;
  unlocks: string[];
  /** Every event any player would have been sent, each once. */
  events: GameEvent[];
  tick(count?: number): GameEvent[];
  join(x: number, z: number, options?: { classId?: ClassId; graces?: number[]; respawnGrace?: number | null }): WorldPlayer;
  /** Puts a player at an offset from the arena's centre. */
  inside(player: WorldPlayer, dx: number, dz: number): void;
  refusals(player: WorldPlayer): string[];
}

function arena(options: { random?: () => number; noBoss?: boolean } = {}): Arena {
  const staged = {
    sent: [],
    credits: [],
    discovered: [],
    unlocks: [],
    events: [],
  } as unknown as Arena;
  const world = new World(
    {
      send: (player, message) => staged.sent.push({ player, message }),
      credit: (player, delta) => staged.credits.push({ player, delta }),
      openChest: async () => true,
      unlock: async (_player, achievement) => {
        staged.unlocks.push(achievement);
        return true;
      },
      discoverGrace: async (player, grace) => {
        staged.discovered.push({ player, id: grace.id });
      },
      saveRespawn: async () => undefined,
      upgradeStat: async () => true,
    },
    {
      spawn: { x: 0, z: 96, radius: 2 },
      camps: options.noBoss ? [] : [{ kind: 'bull_boss', x: ARENA.x, z: ARENA.z, count: 1, radius: 2 }],
      chests: [],
      graces: GRACES,
      random: options.random ?? seeded(7),
    },
  );
  const seen = new Set<string>();
  staged.world = world;
  staged.boss = world.field.creatures[0];
  staged.tick = (count = 1) => {
    const collected: GameEvent[] = [];
    for (let index = 0; index < count; index += 1) {
      world.tick();
      world.beginSnapshots();
      seen.clear();
      for (const player of world.players) {
        const snapshot = JSON.parse(world.snapshotFor(player)) as { e?: GameEvent[] };
        for (const event of snapshot.e ?? []) {
          const key = JSON.stringify(event);
          if (seen.has(key)) continue;
          seen.add(key);
          collected.push(event);
        }
      }
      world.endSnapshots();
    }
    staged.events.push(...collected);
    return collected;
  };
  staged.join = (x, z, { classId = 'duelist', graces = [], respawnGrace = null } = {}) => {
    const player = world.addPlayer({
      userId: `demo-${Math.random()}`,
      slot: 1,
      info: {
        id: 0,
        username: 'demo',
        avatarUrl: null,
        classId,
        appearance: { ...DEFAULT_APPEARANCE },
        level: 1,
        stats: CLASSES.find((item) => item.id === classId)!.baseStats,
      },
      dust: 0,
      enemies: 0,
      animals: 0,
      chests: [],
      graces,
      respawnGrace,
      achievements: [],
    });
    player.state.x = x;
    player.state.z = z;
    return player;
  };
  staged.inside = (player, dx, dz) => {
    player.state.x = ARENA.x + dx;
    player.state.z = ARENA.z + dz;
  };
  staged.refusals = (player) =>
    staged.sent.filter((item) => item.player === player && item.message.t === 'refused').map((item) => (item.message as { reason: string }).reason);
  return staged;
}

let seq = 0;
function input(partial: Partial<ServerInput> = {}): ServerInput {
  seq += 1;
  return { seq, mx: 0, mz: 0, yaw: 0, run: false, dodge: false, attack: false, potion: false, jump: false, interact: false, ...partial };
}

/** Ticks with this input from the player every tick. */
function drive(staged: Arena, player: WorldPlayer, partial: Partial<ServerInput>, ticks: number): GameEvent[] {
  const events: GameEvent[] = [];
  for (let index = 0; index < ticks; index += 1) {
    staged.world.queueInput(player, input(partial));
    events.push(...staged.tick());
  }
  return events;
}

function ofKind<K extends GameEvent['k']>(events: GameEvent[], kind: K): Array<Extract<GameEvent, { k: K }>> {
  return events.filter((event): event is Extract<GameEvent, { k: K }> => event.k === kind);
}

function ticksOf(seconds: number): number {
  return Math.round(seconds * TICK_RATE);
}

function snapshot(staged: Arena, player: WorldPlayer): { b?: number[]; r?: number } {
  staged.world.beginSnapshots();
  const text = staged.world.snapshotFor(player);
  staged.world.endSnapshots();
  return JSON.parse(text) as { b?: number[]; r?: number };
}

/** Only this move can be picked; -1 for none. */
function onlyMove(boss: Creature, id: number): void {
  const { readyAt } = boss.boss!;
  for (let index = 0; index < readyAt.length; index += 1) readyAt[index] = index === id ? 0 : Infinity;
}

/** Its fight already under way with everyone inside counted, facing this player: no roar, no opening wait. */
function engage(staged: Arena, player: WorldPlayer): void {
  const { boss } = staged;
  boss.boss!.engaged = true;
  staged.world.arena.step();
  boss.mode = Mode.Chase;
  boss.target = player;
  boss.yaw = Math.atan2(player.state.x - boss.x, player.state.z - boss.z);
}

function untilTell(staged: Arena, limit = 15): Extract<GameEvent, { k: 'bossTell' }> {
  for (let ticks = 0; ticks < limit; ticks += 1) {
    const [tell] = ofKind(staged.tick(), 'bossTell');
    if (tell) return tell;
  }
  throw new Error('the boss never began a move');
}

/** Ticks until the boss's hit moment, returning that tick's events. */
function untilHit(staged: Arena, limit = TICK_RATE * 5): GameEvent[] {
  for (let ticks = 0; ticks < limit; ticks += 1) {
    const events = staged.tick();
    if (ofKind(events, 'bossHit').length > 0) return events;
  }
  throw new Error('the move never hit');
}

type Private = {
  kill(player: WorldPlayer): void;
  hitCreature(creature: Creature, attacker: WorldPlayer, damage: number, power: number, styleIndex: number): void;
  launchBossShot(boss: Creature, x: number, z: number, yaw: number, form: number, target: WorldPlayer | null): void;
};
const hidden = (world: World): Private => world as unknown as Private;

function hurtBy(events: GameEvent[], move: number): Array<Extract<GameEvent, { k: 'bossDmg' }>> {
  return ofKind(events, 'bossDmg').filter((event) => event.m === move);
}

describe('arena membership and flags (R1, R19)', () => {
  it('sets the mist bit on everyone while the boss lives, the fight bit only on living players inside', () => {
    const staged = arena();
    const inside = staged.join(0, 0);
    staged.inside(inside, 5, 0);
    const outside = staged.join(0, -80);
    const deadInside = staged.join(0, 0);
    staged.inside(deadInside, -5, 0);
    hidden(staged.world).kill(deadInside);
    staged.tick();
    assert.equal(inside.state.arena, ARENA_FOG | ARENA_FIGHT);
    assert.equal(outside.state.arena, ARENA_FOG);
    assert.equal(deadInside.state.arena, ARENA_FOG, 'the dead are not fighting');
    assert.deepEqual(staged.world.arena.fighters, [inside]);
    assert.ok(staged.world.arena.isFighter(inside));
    assert.ok(!staged.world.arena.isFighter(outside));

    staged.world.field.onDeath(staged.boss);
    staged.tick();
    for (const player of [inside, outside]) assert.equal(player.state.arena, 0, 'the mist is down while the boss is');
    assert.equal(staged.world.arena.count, 0);
  });

  it('does nothing at all in a world without the boss', () => {
    const staged = arena({ noBoss: true });
    const player = staged.join(ARENA.x, ARENA.z);
    staged.tick(5);
    assert.equal(player.state.arena, 0);
    assert.equal(staged.world.arena.count, 0);
    assert.equal(staged.world.arena.secondsUntilBack(), 0);
  });

  it('lets players leave at any odd moment without anything throwing', () => {
    for (const move of [BossMove.GravityWell, BossMove.BinaryRain, BossMove.MeteorDive, BossMove.ForkBomb, BossMove.Charge]) {
      for (const leaveAfter of [0.1, 0.9, 1.5, 2.5, 3.5]) {
        const staged = arena();
        const players = [0, 1, 2, 3].map((index) => {
          const player = staged.join(0, 0);
          staged.inside(player, index * 5 - 8, 14);
          return player;
        });
        staged.boss.boss!.phase = 2;
        staged.boss.boss!.ascended = true;
        onlyMove(staged.boss, move);
        engage(staged, players[0]);
        untilTell(staged);
        staged.tick(ticksOf(leaveAfter));
        // The target leaves, another dies, and the boss's quarry for a dive or an orb is gone.
        staged.world.removePlayer(players[0]);
        hidden(staged.world).kill(players[1]);
        staged.tick(TICK_RATE * 2);
        staged.world.removePlayer(players[2]);
        staged.world.removePlayer(players[3]);
        staged.tick(TICK_RATE * 6);
        assert.ok(staged.boss.alive, `${move} at ${leaveAfter}`);
        assert.ok(!staged.boss.boss!.engaged, 'the empty fight ended');
        assert.ok(!staged.boss.boss!.airborne);
        assert.equal(staged.world.bossShots.length, 0);
      }
    }
  });
});

describe('the fog gate (section 5)', () => {
  it('is solid both ways while the boss lives', () => {
    const staged = arena();
    const walker = staged.join(1, -90);
    drive(staged, walker, { mz: -1, run: true, yaw: Math.PI }, TICK_RATE * 2);
    assert.ok(walker.state.z > FOG_GATE.z + FOG_GATE.halfDepth + PLAYER_RADIUS - 0.01, `stopped at the face, z ${walker.state.z}`);
    assert.ok(!isInsideArena(walker.state.x, walker.state.z) || walker.state.z > FOG_GATE.z);

    const leaver = staged.join(1, -100);
    drive(staged, leaver, { mz: 1, run: true, yaw: 0 }, TICK_RATE * 2);
    assert.ok(leaver.state.z < FOG_GATE.z - FOG_GATE.halfDepth - PLAYER_RADIUS + 0.01, `stopped at the inner face, z ${leaver.state.z}`);
  });

  it('walks you in on interact: the reach, the walk, then you are a fighter and the fight opens', () => {
    const staged = arena();
    const player = staged.join(0.5, -93.5);
    assert.ok(canEnterFog(player.state.x, player.state.z));
    const events = drive(staged, player, { interact: true }, 1);
    const [enter] = ofKind(events, 'fogEnter');
    assert.deepEqual(enter, { k: 'fogEnter', v: player.id, x: 0.5, z: FOG_GATE.z + FOG_WALK_START });
    assert.ok(Math.abs(player.state.fogTime - FOG_WALK_SECONDS) < 1e-9);
    assert.ok(isInvulnerable(player.state, player.derived), 'untouchable while walking');
    assert.ok(!staged.world.arena.isFighter(player));
    // Input is ignored throughout: it tries to run back out and attack the whole time.
    const walk = drive(staged, player, { mz: 1, run: true, attack: true, interact: true, yaw: 0 }, ticksOf(FOG_WALK_SECONDS) + 1);
    assert.equal(player.state.fogTime, 0);
    assert.ok(Math.abs(player.state.z - (FOG_GATE.z + FOG_WALK_START - FOG_WALK_DISTANCE)) < 0.05, `inside at z ${player.state.z}`);
    assert.equal(ofKind(walk, 'fogEnter').length, 0, 'one walk per press');
    assert.ok(staged.world.arena.isFighter(player), 'a fighter once through');
    assert.equal(player.state.arena, ARENA_FOG | ARENA_FIGHT);
    assert.equal(ofKind(staged.events, 'bossRoar').length, 1, 'the fight opened');
    assert.ok(staged.boss.boss!.engaged);
  });

  it('walks a silent client through too', () => {
    const staged = arena();
    const player = staged.join(0, -93);
    drive(staged, player, { interact: true }, 1);
    staged.tick(ticksOf(FOG_WALK_SECONDS) + 10);
    assert.equal(player.state.fogTime, 0);
    assert.ok(player.state.z < FOG_GATE.z - 1, `walked in by the server, z ${player.state.z}`);
    assert.ok(staged.world.arena.isFighter(player));
  });

  it('does nothing for someone busy, resting, dead, too far, or while the boss is down', () => {
    const cases: Array<[string, (staged: Arena, player: WorldPlayer) => void]> = [
      ['attacking', (_staged, player) => (player.state.attackTime = 0.5)],
      ['rolling', (_staged, player) => (player.state.dodgeTime = DODGE_SECONDS)],
      ['resting', (_staged, player) => (player.state.resting = VIGIL.id)],
      ['dead', (staged, player) => hidden(staged.world).kill(player)],
      ['too far', (_staged, player) => (player.state.z = -88)],
      ['boss down', (staged) => staged.world.field.onDeath(staged.boss)],
    ];
    for (const [name, setup] of cases) {
      const staged = arena();
      const player = staged.join(0, -93.5);
      staged.tick();
      setup(staged, player);
      staged.tick();
      const events = drive(staged, player, { interact: true, yaw: Number.NaN }, 1);
      assert.equal(ofKind(events, 'fogEnter').length, 0, name);
      assert.equal(player.state.fogTime, 0, name);
    }
  });

  it('lets anyone walk in and out freely while the boss is down', () => {
    const staged = arena();
    staged.world.field.onDeath(staged.boss);
    const player = staged.join(0, -90);
    drive(staged, player, { mz: -1, run: true, yaw: Math.PI }, TICK_RATE * 2);
    assert.ok(player.state.z < FOG_GATE.z - 3, `walked in, z ${player.state.z}`);
    drive(staged, player, { mz: 1, run: true, yaw: 0 }, TICK_RATE * 2);
    assert.ok(player.state.z > FOG_GATE.z + 3, `walked out, z ${player.state.z}`);
  });

  it('tells a fighter at the mist from inside that it will not let them out, at most once a second', () => {
    const staged = arena();
    const player = staged.join(0, -97.5);
    staged.tick();
    assert.ok(staged.world.arena.isFighter(player));
    drive(staged, player, { interact: true, yaw: Number.NaN }, 20);
    assert.deepEqual(staged.refusals(player), ['fog_sealed']);
    drive(staged, player, { interact: true, yaw: Number.NaN }, 15);
    assert.deepEqual(staged.refusals(player), ['fog_sealed', 'fog_sealed']);
    assert.equal(player.state.fogTime, 0, 'and no walk out');
  });
});

describe('sprint (section 11)', () => {
  it('is free outside a fight and costs stamina inside one', () => {
    const staged = arena();
    const runner = staged.join(0, 40);
    const fighter = staged.join(0, 0);
    staged.inside(fighter, -10, 0);
    staged.tick();
    drive(staged, runner, { mz: -1, run: true, yaw: Math.PI }, TICK_RATE * 3);
    assert.equal(runner.state.stamina, runner.derived.maxStamina, 'free on the road');
    assert.equal(runner.state.arena & ARENA_FIGHT, 0);
    onlyMove(staged.boss, -1);
    const start = fighter.state.stamina;
    drive(staged, fighter, { mx: 1, run: true, yaw: Math.PI / 2 }, TICK_RATE * 2);
    assert.ok(fighter.state.stamina < start - 15, `costs stamina in the fight: ${fighter.state.stamina}`);
  });
});

describe('scaling with the number of fighters (R4, R5, R16)', () => {
  it('raises health and stance with each fighter, keeping the share, and the bar shows the count', () => {
    const staged = arena();
    const { boss } = staged;
    onlyMove(boss, -1);
    const first = staged.join(0, 0);
    staged.inside(first, 0, 12);
    staged.tick();
    assert.equal(boss.maxHealth, bossMaxHealth(1));
    boss.health = boss.maxHealth * 0.4;
    boss.boss!.stance = 100;
    boss.boss!.stanceHitAt = staged.world.time;
    const second = staged.join(0, 0);
    staged.inside(second, 0, 14);
    staged.tick();
    assert.equal(boss.maxHealth, 2660);
    assert.ok(Math.abs(boss.health / boss.maxHealth - 0.4) < 1e-9, 'joined at 40%, still 40%');
    assert.equal(boss.boss!.stanceMax, bossStanceMax(2));
    assert.ok(Math.abs(boss.boss!.stance - (100 / bossStanceMax(1)) * bossStanceMax(2)) < 1e-6);
    assert.equal(boss.poiseMax, BOSS_KIND.poise * 1.8);
    const bar = snapshot(staged, first).b!;
    assert.deepEqual(bar.slice(0, 4), [boss.id, CREATURE_BY_ID.get('bull_boss')!.index, Math.ceil(boss.health), 2660]);
    assert.deepEqual(bar.slice(6), [2, 1], 'two fighters, phase 1');

    hidden(staged.world).kill(second);
    staged.tick();
    assert.equal(boss.maxHealth, bossMaxHealth(1));
    assert.ok(Math.abs(boss.health / boss.maxHealth - 0.4) < 1e-9, 'one dies, the share stays');
    assert.equal(snapshot(staged, first).b![6], 1);
  });

  it('sends the bar only to fighters, and the return timer only near the arena while it is down (R8)', () => {
    const staged = arena();
    const fighter = staged.join(0, 0);
    staged.inside(fighter, 0, 10);
    const near = staged.join(0, -80);
    const far = staged.join(0, 60);
    staged.tick();
    assert.ok(snapshot(staged, fighter).b);
    assert.equal(snapshot(staged, near).b, undefined);
    assert.equal(snapshot(staged, far).b, undefined);
    assert.equal(snapshot(staged, near).r, undefined, 'no timer while it lives');
    staged.world.field.onDeath(staged.boss);
    staged.tick();
    assert.equal(snapshot(staged, near).r, BOSS_FIGHT.respawnSeconds);
    assert.equal(snapshot(staged, fighter).r, BOSS_FIGHT.respawnSeconds);
    assert.equal(snapshot(staged, far).r, undefined, 'only within the timer range');
    assert.equal(snapshot(staged, fighter).b, undefined);
    staged.tick(TICK_RATE * 10);
    assert.equal(snapshot(staged, near).r, BOSS_FIGHT.respawnSeconds - 10);
  });

  it('hits harder and attacks more often with a crowd', () => {
    assert.equal(bossDamageScale(1), 1);
    const staged = arena();
    const players = [0, 1, 2, 3, 4].map((index) => {
      const player = staged.join(0, 0);
      staged.inside(player, index - 2, 4);
      return player;
    });
    onlyMove(staged.boss, BossMove.Swipe);
    engage(staged, players[2]);
    untilTell(staged);
    const events = untilHit(staged);
    const hurt = hurtBy(events, BossMove.Swipe);
    assert.ok(hurt.length >= 3);
    for (const item of hurt) assert.equal(item.dmg, Math.round(BOSS_MOVES.swipe.damage * bossDamageScale(5)));
    const cooldown = staged.boss.boss!.readyAt[BossMove.Swipe] - staged.world.time;
    assert.ok(cooldown < BOSS_MOVES.swipe.cooldownSeconds * 0.9, `cooldown ${cooldown}`);
  });

  it('can be poise-staggered only once every few seconds', () => {
    const staged = arena();
    const player = staged.join(0, 0, { classId: 'juggernaut' });
    staged.inside(player, 0, 4);
    onlyMove(staged.boss, -1);
    engage(staged, player);
    const { boss } = staged;
    boss.mode = Mode.Recover;
    boss.timer = 100;
    boss.boss!.immuneLeft = 1000;
    hidden(staged.world).hitCreature(boss, player, 1, boss.poiseMax, 0);
    assert.equal(boss.mode, Mode.Stagger);
    boss.mode = Mode.Recover;
    boss.timer = 100;
    staged.tick(TICK_RATE);
    hidden(staged.world).hitCreature(boss, player, 1, boss.poiseMax, 0);
    assert.equal(boss.mode, Mode.Recover, 'not again within the immunity');
    staged.tick(ticksOf(BOSS_FIGHT.poiseImmuneSeconds));
    hidden(staged.world).hitCreature(boss, player, 1, boss.poiseMax, 0);
    assert.equal(boss.mode, Mode.Stagger);
  });
});

describe('hits on the boss (R13, R14)', () => {
  it('ignores hits from anyone not in the fight, and the mist swallows shots fired through it', () => {
    const staged = arena();
    const fighter = staged.join(0, 0);
    staged.inside(fighter, 0, 20);
    const outsider = staged.join(0, -90, { classId: 'ranger' });
    onlyMove(staged.boss, -1);
    staged.tick();
    const { boss } = staged;
    const health = boss.health;
    hidden(staged.world).hitCreature(boss, outsider, 50, 500, 0);
    assert.equal(boss.health, health, 'no damage');
    assert.equal(boss.boss!.stance, 0, 'no stance');
    assert.ok(!boss.hitters.has(outsider), 'no loot credit');

    // An arrow from the apron, straight up the road at the boss.
    boss.mode = Mode.Recover;
    boss.timer = 100;
    staged.world.queueInput(outsider, input({ attack: true, yaw: Math.PI }));
    const events: GameEvent[] = [];
    for (let ticks = 0; ticks < TICK_RATE * 3; ticks += 1) {
      staged.world.queueInput(outsider, input({ yaw: Math.PI }));
      events.push(...staged.tick());
    }
    const [shot] = ofKind(events, 'shot');
    assert.ok(shot, 'the arrow flew');
    const [end] = ofKind(events, 'shotEnd');
    assert.equal(end.hit, 0);
    assert.ok(Math.abs(end.z - FOG_GATE.z) < 0.5, `ended in the mist at z ${end.z}`);
    assert.equal(boss.health, health);
    assert.equal(ofKind(events, 'hit').length, 0);
  });

  it('only ever hurts fighters: a stomp ring reaching past the gate leaves the people outside alone', () => {
    const staged = arena();
    const fighter = staged.join(0, 0);
    staged.inside(fighter, 0, 25);
    const watcher = staged.join(0, -93);
    onlyMove(staged.boss, BossMove.Stomp);
    staged.boss.x = ARENA.x;
    staged.boss.z = ARENA.z + 20;
    engage(staged, fighter);
    assert.equal(untilTell(staged).m, BossMove.Stomp);
    staged.tick(TICK_RATE * 5);
    assert.ok(Math.abs(watcher.state.z - (ARENA.z + 20)) < BOSS_MOVES.stomp.ringMaxRadius, 'the ring reached them');
    assert.equal(ofKind(staged.events, 'bossDmg').filter((event) => event.v === watcher.id).length, 0);
    assert.equal(watcher.state.health, watcher.derived.maxHealth);
    assert.equal(hurtBy(staged.events, BossMove.Stomp).filter((event) => event.v === fighter.id).length, 1);
  });

  it('ends its projectiles at the arena edge', () => {
    const staged = arena();
    const player = staged.join(0, 0);
    staged.inside(player, 0, 12);
    onlyMove(staged.boss, BossMove.Fireballs);
    engage(staged, player);
    untilTell(staged);
    staged.tick(ticksOf(BOSS_MOVES.fireballs.windupSeconds) + 1);
    staged.inside(player, 20, -20);
    staged.tick(TICK_RATE * 5);
    const ends = ofKind(staged.events, 'bossShotEnd');
    assert.equal(ends.length, fireballCount(1));
    for (const end of ends) assert.ok(Math.hypot(end.x - ARENA.x, end.z - ARENA.z) <= ARENA.radius + 0.5, `ended at ${end.x}, ${end.z}`);
    assert.equal(staged.world.bossShots.length, 0);
  });

  it('never has more than its cap of projectiles in the air', () => {
    const staged = arena();
    const player = staged.join(0, 0);
    staged.inside(player, 0, 10);
    staged.tick();
    for (let index = 0; index < 40; index += 1) {
      hidden(staged.world).launchBossShot(staged.boss, ARENA.x, ARENA.z, index, BossShotForm.Fire, null);
    }
    assert.equal(staged.world.bossShots.length, MAX_BOSS_SHOTS);
  });
});

describe('the empty fight (R6)', () => {
  it('resets 2 seconds after everyone dies: full health, phase 1, home, mist still up', () => {
    const staged = arena();
    const { boss } = staged;
    const a = staged.join(0, 0);
    const b = staged.join(0, 0);
    staged.inside(a, 0, 10);
    staged.inside(b, 3, 10);
    onlyMove(boss, -1);
    staged.tick();
    boss.health = boss.maxHealth * 0.3;
    boss.boss!.phase = 2;
    boss.boss!.ascended = true;
    boss.hitters.set(a, staged.world.time);
    hidden(staged.world).kill(a);
    hidden(staged.world).kill(b);
    staged.tick(ticksOf(BOSS_FIGHT.emptySeconds) - 1);
    assert.ok(boss.boss!.engaged, 'not yet');
    staged.tick(2);
    assert.ok(!boss.boss!.engaged);
    assert.equal(boss.health, bossMaxHealth(1));
    assert.equal(boss.maxHealth, bossMaxHealth(1));
    assert.equal(boss.boss!.phase, 1);
    assert.equal(boss.boss!.ascended, false);
    assert.equal(boss.hitters.size, 0);
    assert.equal(a.state.arena & ARENA_FOG, ARENA_FOG, 'the mist stays');
  });

  it('is held open while someone is walking in, and they join it', () => {
    const staged = arena();
    const { boss } = staged;
    const last = staged.join(0, 0);
    staged.inside(last, 0, 10);
    const walker = staged.join(0, -93.5);
    onlyMove(boss, -1);
    staged.tick();
    boss.health = boss.maxHealth * 0.5;
    drive(staged, walker, { interact: true }, 1);
    hidden(staged.world).kill(last);
    // A silent client is walked by the server a few ticks behind.
    staged.tick(ticksOf(FOG_WALK_SECONDS) + 12);
    assert.ok(boss.boss!.engaged, 'the fight stayed open');
    assert.ok(staged.world.arena.isFighter(walker));
    assert.ok(Math.abs(boss.health / boss.maxHealth - 0.5) < 1e-6, 'and it did not heal');
  });

  it('puts it straight home if it was in the sky', () => {
    const staged = arena({ random: () => 0 });
    const { boss } = staged;
    const player = staged.join(0, 0);
    staged.inside(player, 0, 20);
    boss.boss!.phase = 2;
    boss.boss!.ascended = true;
    onlyMove(boss, BossMove.MeteorDive);
    engage(staged, player);
    untilTell(staged);
    // Just after take-off, so the empty fight ends before it would land.
    staged.tick(ticksOf(BOSS_MOVES.meteorDive.crouchSeconds) + 1);
    assert.ok(boss.boss!.airborne);
    hidden(staged.world).kill(player);
    staged.tick(ticksOf(BOSS_FIGHT.emptySeconds) + 2);
    assert.ok(!boss.boss!.airborne);
    assert.ok(Math.hypot(boss.x - ARENA.x, boss.z - ARENA.z) < 1.5, 'home at once');
    assert.equal(boss.mode, Mode.Idle);
    staged.tick(TICK_RATE * 3);
    assert.equal(ofKind(staged.events, 'bossHit').length, 0, 'it never lands');
  });
});

describe('victory, the boss grace and the return (R7 to R12)', () => {
  it('rewards every fighter and recent hitter once, lights the lectern for them, and drops the mist', () => {
    const staged = arena();
    const { boss } = staged;
    const killer = staged.join(0, 0);
    const bystander = staged.join(0, 0);
    const helper = staged.join(0, -80);
    staged.inside(killer, 0, 4);
    staged.inside(bystander, 10, 10);
    onlyMove(boss, -1);
    staged.tick();
    boss.mode = Mode.Recover;
    boss.timer = 100;
    boss.hitters.set(helper, staged.world.time - 30);
    boss.hitters.set(killer, staged.world.time);
    hidden(staged.world).hitCreature(boss, killer, boss.health + 10, 0, 0);
    assert.equal(boss.mode, Mode.Dead);
    const kills = staged.credits.filter((item) => item.delta.bossKills === 1).map((item) => item.player);
    assert.deepEqual(new Set(kills), new Set([killer, bystander, helper]));
    assert.equal(kills.length, 3, 'each once');
    for (const player of [killer, bystander, helper]) {
      assert.ok(player.graces.has(BOSS_GRACE_ID));
      assert.ok(staged.sent.some((item) => item.player === player && item.message.t === 'grace' && item.message.id === BOSS_GRACE_ID));
      assert.ok(staged.discovered.some((item) => item.player === player && item.id === BOSS_GRACE_ID), 'saved');
      assert.ok(player.achievements.has('bull_slayer'));
    }
    staged.tick();
    assert.equal(killer.state.arena, 0, 'the mist is down');
    assert.equal(staged.world.arena.count, 0);
  });

  it('comes back exactly 60 seconds later, and anyone inside, even resting at the lectern, is in the new fight', () => {
    const staged = arena();
    const { boss } = staged;
    const rester = staged.join(LECTERN.x, LECTERN.z + 2, { graces: [BOSS_GRACE_ID] });
    const outside = staged.join(0, -80);
    staged.world.field.onDeath(boss);
    staged.tick();
    // Resting at the lectern is allowed while it's down.
    drive(staged, rester, { interact: true, yaw: Number.NaN }, 1);
    assert.equal(rester.state.resting, BOSS_GRACE_ID);
    assert.equal(rester.respawnGrace, BOSS_GRACE_ID);
    let spawnTick = -1;
    // The death tick was before the first tick above; that tick and the drive were ticks 1 and 2.
    for (let ticks = 3; ticks <= ticksOf(BOSS_FIGHT.respawnSeconds) + 5 && spawnTick < 0; ticks += 1) {
      if (ofKind(staged.tick(), 'bossSpawn').length > 0) spawnTick = ticks;
    }
    assert.equal(spawnTick, ticksOf(BOSS_FIGHT.respawnSeconds), 'exactly 60 s after the death tick');
    assert.ok(boss.alive);
    assert.equal(boss.health, bossMaxHealth(1));
    assert.equal(boss.boss!.phase, 1);
    staged.tick();
    assert.equal(rester.state.resting, 0, 'stood up');
    assert.ok(staged.world.arena.isFighter(rester));
    assert.equal(outside.state.arena, ARENA_FOG, 'the mist is back');
    assert.ok(boss.boss!.engaged);
    assert.equal(ofKind(staged.events, 'bossRoar').length, 0, 'it rises first');
    staged.tick(ticksOf(BOSS_FIGHT.spawnSeconds));
    assert.equal(ofKind(staged.events, 'bossRoar').length, 1, 'then roars');
    assert.ok(!staged.refusals(rester).includes('interrupted'), 'no refusal for being stood up');
  });

  it('travel to the lectern while it lives puts you inside, in the fight, without moving your way back', () => {
    const staged = arena();
    const player = staged.join(VIGIL.x, VIGIL.z, { graces: [VIGIL.id, BOSS_GRACE_ID] });
    const seat = graceSeat(VIGIL, 0);
    player.state.x = seat.x;
    player.state.z = seat.z;
    player.state.resting = VIGIL.id;
    player.respawnGrace = VIGIL.id;
    player.state.health = 10;
    staged.tick();
    staged.world.handleAction(player, { t: 'travel', grace: BOSS_GRACE_ID });
    assert.equal(player.state.resting, 0, 'standing');
    assert.ok(Math.abs(player.state.z - ARENA_ARRIVAL.z) < 0.01);
    assert.ok(Math.abs(player.state.x - ARENA_ARRIVAL.x) <= ARENA_ARRIVAL.spread + 0.01);
    assert.equal(player.state.health, player.derived.maxHealth, 'refilled');
    assert.equal(player.respawnGrace, VIGIL.id, 'the way back is unchanged');
    const events = staged.tick();
    assert.ok(staged.world.arena.isFighter(player));
    assert.ok(staged.boss.boss!.engaged, 'a fight started with them');
    assert.ok(ofKind(events, 'respawn').some((event) => event.v === player.id), 'with the arrival effect');
  });

  it('travel to the lectern while it is down seats you there like any grace', () => {
    const staged = arena();
    staged.world.field.onDeath(staged.boss);
    const player = staged.join(VIGIL.x, VIGIL.z, { graces: [VIGIL.id, BOSS_GRACE_ID] });
    player.state.resting = VIGIL.id;
    staged.tick();
    staged.world.handleAction(player, { t: 'travel', grace: BOSS_GRACE_ID });
    assert.equal(player.state.resting, BOSS_GRACE_ID);
    assert.equal(player.respawnGrace, BOSS_GRACE_ID);
    assert.ok(Math.hypot(player.state.x - LECTERN.x, player.state.z - LECTERN.z) < 2.5);
  });

  it('refuses travel to an unlit lectern, and resting at it while the boss lives', () => {
    const staged = arena();
    const traveller = staged.join(VIGIL.x, VIGIL.z, { graces: [VIGIL.id] });
    traveller.state.resting = VIGIL.id;
    staged.world.handleAction(traveller, { t: 'travel', grace: BOSS_GRACE_ID });
    assert.deepEqual(staged.refusals(traveller), ['not_discovered']);
    const rester = staged.join(LECTERN.x, LECTERN.z + 2, { graces: [BOSS_GRACE_ID] });
    staged.tick();
    drive(staged, rester, { interact: true, yaw: Number.NaN }, 1);
    assert.equal(rester.state.resting, 0);
    assert.deepEqual(staged.refusals(rester), ['enemies_near']);
  });

  it('is not lit by walking past while the boss lives, but is while it is down', () => {
    const staged = arena();
    const player = staged.join(LECTERN.x + 2, LECTERN.z);
    staged.tick(12);
    assert.ok(!player.graces.has(BOSS_GRACE_ID));
    staged.world.field.onDeath(staged.boss);
    staged.tick(12);
    assert.ok(player.graces.has(BOSS_GRACE_ID));
  });

  it('brings a save whose last grace is the lectern back at Mistgate Vigil while the boss lives (R10)', () => {
    const staged = arena();
    const joiner = staged.join(0, 0, { graces: [BOSS_GRACE_ID], respawnGrace: BOSS_GRACE_ID });
    // join() moves them after addPlayer, so check where addPlayer put them with a fresh one.
    const fresh = staged.world.addPlayer({
      userId: 'demo-fresh',
      slot: 1,
      info: { ...joiner.info, id: 0 },
      dust: 0,
      enemies: 0,
      animals: 0,
      chests: [],
      graces: [BOSS_GRACE_ID],
      respawnGrace: BOSS_GRACE_ID,
      achievements: [],
    });
    assert.ok(Math.hypot(fresh.state.x - VIGIL.x, fresh.state.z - VIGIL.z) < 4, 'joined at the vigil');
    assert.equal(fresh.respawnGrace, BOSS_GRACE_ID, 'still saved as the lectern');
    staged.inside(fresh, 0, 10);
    staged.tick();
    hidden(staged.world).kill(fresh);
    staged.tick(ticksOf(RESPAWN_SECONDS) + 2);
    assert.ok(fresh.state.deadTime <= 0);
    assert.ok(Math.hypot(fresh.state.x - VIGIL.x, fresh.state.z - VIGIL.z) < 4, 'died in the fight, back at the vigil');
    assert.ok(!staged.world.arena.isFighter(fresh));

    staged.world.field.onDeath(staged.boss);
    staged.tick();
    hidden(staged.world).kill(fresh);
    staged.tick(ticksOf(RESPAWN_SECONDS) + 2);
    assert.ok(Math.hypot(fresh.state.x - LECTERN.x, fresh.state.z - LECTERN.z) < 4, 'while it is down, the lectern itself');
  });
});

describe('the moves', () => {
  it('Gravity Well: pulls fighters in reach, a roll at the opening escapes, running out beats it, then it collapses', () => {
    const staged = arena();
    const { boss } = staged;
    const { gravityWell } = BOSS_MOVES;
    const stander = staged.join(0, 0);
    const runner = staged.join(0, 0);
    const roller = staged.join(0, 0);
    const far = staged.join(0, 0);
    staged.inside(stander, 0, 5);
    staged.inside(runner, 0, 10);
    staged.inside(roller, 15, 0);
    staged.inside(far, 0, -gravityWell.pullRadius - 3);
    onlyMove(boss, BossMove.GravityWell);
    engage(staged, stander);
    const tell = untilTell(staged);
    assert.equal(tell.m, BossMove.GravityWell);
    assert.deepEqual([tell.tx, tell.tz], [ARENA.x, ARENA.z], 'centred on itself');
    staged.tick(ticksOf(gravityWell.windupSeconds) - 1);
    roller.state.dodgeTime = DODGE_SECONDS;
    roller.state.dodgeX = 0;
    roller.state.dodgeZ = 0;
    const hit = staged.tick();
    assert.equal(ofKind(hit, 'bossHit').length, 1);
    for (const player of [stander, runner]) {
      assert.equal(player.state.pullTime, gravityWell.pullSeconds);
      assert.deepEqual([player.state.pullX, player.state.pullZ], [ARENA.x, ARENA.z]);
    }
    assert.equal(roller.state.pullTime, 0, 'rolling at the opening');
    assert.equal(far.state.pullTime, 0, 'out of reach');
    assert.equal(boss.mode, Mode.Recover, 'it channels the well');
    const pulse: GameEvent[] = [];
    for (let ticks = 0; ticks < ticksOf(gravityWell.pullSeconds) + 2; ticks += 1) {
      staged.world.queueInput(stander, input({ yaw: Number.NaN }));
      staged.world.queueInput(runner, input({ mz: 1, run: true, yaw: 0 }));
      pulse.push(...staged.tick());
    }
    const [collapse] = ofKind(pulse, 'bossPulse');
    assert.deepEqual(collapse, { k: 'bossPulse', c: boss.id, m: BossMove.GravityWell, x: ARENA.x, z: ARENA.z, r: gravityWell.blastRadius });
    const hurt = hurtBy(pulse, BossMove.GravityWell);
    assert.deepEqual(hurt.map((event) => event.v), [stander.id], 'only the one who stood still');
    assert.equal(hurt[0].dmg, Math.round(gravityWell.damage * bossDamageScale(4)));
    assert.ok(Math.hypot(runner.state.x - ARENA.x, runner.state.z - ARENA.z) > gravityWell.blastRadius + 2, 'the runner got away');
  });

  it('Gravity Well: a stance break during the pull cancels it harmlessly', () => {
    const staged = arena();
    const { boss } = staged;
    const player = staged.join(0, 0);
    staged.inside(player, 0, 6);
    onlyMove(boss, BossMove.GravityWell);
    engage(staged, player);
    untilTell(staged);
    untilHit(staged);
    assert.ok(player.state.pullTime > 0);
    staged.world.field.breakStance(boss);
    assert.equal(player.state.pullTime, 0);
    const pulses = ofKind(staged.tick(TICK_RATE * 3), 'bossPulse');
    assert.ok(ofKind(staged.events, 'bossPulse').some((event) => event.r === 0), 'a fizzle');
    assert.equal(pulses.filter((event) => event.r > 0).length, 0);
    assert.equal(hurtBy(staged.events, BossMove.GravityWell).length, 0);
  });

  it('Binary Rain: marks every fighter and some extras on a schedule; moving out avoids it, jumping does not', () => {
    const staged = arena();
    const { boss } = staged;
    const { binaryRain } = BOSS_MOVES;
    const stander = staged.join(0, 0);
    const mover = staged.join(0, 0);
    const jumper = staged.join(0, 0);
    staged.inside(stander, 5, 0);
    staged.inside(mover, -7, 0);
    staged.inside(jumper, 0, 9);
    onlyMove(boss, BossMove.BinaryRain);
    engage(staged, stander);
    untilTell(staged);
    const hit = untilHit(staged);
    const [marks] = ofKind(hit, 'bossMarks');
    assert.equal(marks.m, BossMove.BinaryRain);
    assert.equal(marks.p.length, rainMarkCount(3, 1) * 2);
    assert.deepEqual([marks.d, marks.s, marks.r], [binaryRain.firstDelay, binaryRain.stagger, binaryRain.markRadius]);
    const spots = [];
    for (let index = 0; index < marks.p.length; index += 2) spots.push([marks.p[index], marks.p[index + 1]]);
    assert.deepEqual(spots.slice(0, 3), [
      [ARENA.x + 5, ARENA.z],
      [ARENA.x - 7, ARENA.z],
      [ARENA.x, ARENA.z + 9],
    ], 'the fighters, nearest first');
    for (const [x, z] of spots) {
      assert.equal(Math.round(x * 10) / 10, x);
      assert.ok(Math.hypot(x - ARENA.x, z - ARENA.z) <= 30.1);
    }
    staged.inside(mover, -7, 8);
    jumper.state.jumpTime = JUMP_SECONDS / 2;
    staged.tick(ticksOf(binaryRain.firstDelay) - 2);
    assert.equal(hurtBy(staged.events, BossMove.BinaryRain).length, 0, 'nothing before the first lands');
    staged.tick(ticksOf(binaryRain.firstDelay + marks.p.length * binaryRain.stagger));
    const hurt = hurtBy(staged.events, BossMove.BinaryRain).map((event) => event.v);
    assert.ok(hurt.includes(stander.id), 'standing still is how it hits');
    assert.ok(hurt.includes(jumper.id), 'a jump does not help');
    assert.ok(!hurt.includes(mover.id), 'moving does');
    assert.equal(boss.boss!.markCount, 0, 'all landed');
  });

  it('Binary Rain: never more than its cap of glyphs, whatever the crowd', () => {
    const staged = arena();
    const players = Array.from({ length: 30 }, (_, index) => {
      const player = staged.join(0, 0);
      staged.inside(player, (index % 6) * 4 - 10, Math.floor(index / 6) * 4 - 8);
      return player;
    });
    onlyMove(staged.boss, BossMove.BinaryRain);
    staged.boss.boss!.phase = 2;
    engage(staged, players[0]);
    untilTell(staged);
    const [marks] = ofKind(untilHit(staged), 'bossMarks');
    assert.ok(marks.p.length / 2 <= MAX_BOSS_MARKS);
    assert.equal(marks.p.length / 2, Math.min(MAX_BOSS_MARKS, rainMarkCount(30, 2)));
  });

  it('Root Access: forced once at half health, unbreakable, a nova, then phase 2 and its moves', () => {
    const staged = arena();
    const { boss } = staged;
    const { ascend } = BOSS_MOVES;
    const near = staged.join(0, 0);
    const far = staged.join(0, 0);
    staged.inside(near, 0, 4);
    staged.inside(far, 0, -(ascend.novaRadius + 3));
    onlyMove(boss, BossMove.Swipe);
    engage(staged, near);
    boss.health = boss.maxHealth * 0.5;
    const tell = untilTell(staged);
    assert.equal(tell.m, BossMove.Ascend, 'in place of the swipe');
    assert.equal(tell.t, ascend.windupSeconds);
    assert.equal(staged.world.field.addStance(boss, 10_000), false, 'its stance can not break now');
    const hit = untilHit(staged);
    const hurt = hurtBy(hit, BossMove.Ascend);
    assert.deepEqual(hurt.map((event) => event.v), [near.id]);
    assert.equal(hurt[0].dmg, Math.round(ascend.damage * bossDamageScale(2)));
    assert.equal(boss.boss!.phase, 2);
    assert.equal(snapshot(staged, near).b![7], 2, 'the bar shows phase 2');
    assert.ok(moveUsable(BossMove.MeteorDive, 2) && moveUsable(BossMove.ForkBomb, 2));
    assert.ok(!moveUsable(BossMove.MeteorDive, 1) && !moveUsable(BossMove.ForkBomb, 1));
    assert.ok(!moveUsable(BossMove.Ascend, 2), 'never picked by chance');
    staged.tick(TICK_RATE * 4);
    assert.equal(ofKind(staged.events, 'bossTell').filter((event) => event.m === BossMove.Ascend).length, 1, 'once a fight');
  });

  it('Root Access: waits for a stun to end, and a killing blow skips it', () => {
    const staged = arena();
    const { boss } = staged;
    const player = staged.join(0, 0);
    staged.inside(player, 0, 4);
    onlyMove(boss, BossMove.Swipe);
    engage(staged, player);
    staged.world.field.breakStance(boss);
    boss.health = boss.maxHealth * 0.4;
    staged.tick(TICK_RATE * 2);
    assert.equal(ofKind(staged.events, 'bossTell').length, 0, 'not while stunned');
    let tell: Extract<GameEvent, { k: 'bossTell' }> | undefined;
    for (let ticks = 0; ticks < TICK_RATE * 12 && !tell; ticks += 1) [tell] = ofKind(staged.tick(), 'bossTell');
    assert.equal(tell?.m, BossMove.Ascend, 'after it gets up');

    const second = arena();
    const killer = second.join(0, 0);
    second.inside(killer, 0, 4);
    onlyMove(second.boss, BossMove.Swipe);
    engage(second, killer);
    second.boss.mode = Mode.Recover;
    second.boss.timer = 100;
    hidden(second.world).hitCreature(second.boss, killer, second.boss.health, 0, 0);
    second.tick(TICK_RATE * 3);
    assert.equal(second.boss.mode, Mode.Dead);
    assert.equal(ofKind(second.events, 'bossTell').length, 0);
  });

  it('Bit Bolts: five in phase 2', () => {
    const staged = arena();
    const player = staged.join(0, 0);
    staged.inside(player, 0, 15);
    staged.boss.boss!.phase = 2;
    staged.boss.boss!.ascended = true;
    onlyMove(staged.boss, BossMove.Fireballs);
    engage(staged, player);
    untilTell(staged);
    const shots = ofKind(untilHit(staged), 'bossShot');
    assert.equal(shots.length, fireballCount(2));
    for (const shot of shots) assert.equal(shot.f, undefined, 'plain bolts carry no form');
  });

  it('Stack Overflow: goes for someone far, follows them in the sky untouchable, locks, then crashes and rings out', () => {
    const staged = arena({ random: () => 0 });
    const { boss } = staged;
    const { meteorDive } = BOSS_MOVES;
    const quarry = staged.join(0, 0);
    const jumper = staged.join(0, 0);
    const stander = staged.join(0, 0);
    staged.inside(quarry, 0, 20);
    staged.inside(jumper, -12, 20);
    staged.inside(stander, 12, 21);
    boss.boss!.phase = 2;
    boss.boss!.ascended = true;
    onlyMove(boss, BossMove.MeteorDive);
    engage(staged, stander);
    const tell = untilTell(staged);
    assert.equal(tell.m, BossMove.MeteorDive);
    assert.equal(tell.v, quarry.id, 'a far fighter');
    assert.deepEqual([tell.tx, tell.tz], [ARENA.x, ARENA.z + 20]);
    staged.tick(ticksOf(meteorDive.crouchSeconds) - 2);
    assert.ok(!boss.boss!.airborne, 'still crouching');
    staged.tick(3);
    assert.ok(boss.boss!.airborne, 'up in the sky');
    assert.ok(staged.world.field.untouchable(boss));
    const health = boss.health;
    hidden(staged.world).hitCreature(boss, stander, 100, 10_000, 0);
    assert.equal(boss.health, health, 'nothing touches it up there');
    assert.equal(staged.world.field.addStance(boss, 10_000), false);
    // The quarry runs across; the landing follows until it locks.
    staged.inside(quarry, 4, 16);
    staged.tick(ticksOf(0.5));
    const aims = ofKind(staged.events, 'bossAim');
    assert.ok(aims.length >= 2);
    assert.deepEqual([aims[aims.length - 1].tx, aims[aims.length - 1].tz], [ARENA.x + 4, ARENA.z + 16], 'it followed');
    // Run until it locks, then the quarry stands right there, jumping. The jumper stands where the ring will pass.
    for (let guard = 0; guard < TICK_RATE * 4 && boss.mode === Mode.Windup && boss.timer > meteorDive.lockSeconds - 0.05; guard += 1) staged.tick();
    const locked = ofKind(staged.events, 'bossAim').at(-1)!;
    staged.inside(quarry, 30, 0);
    staged.tick();
    assert.deepEqual([ofKind(staged.events, 'bossAim').at(-1)!.tx], [locked.tx], 'no more following after the lock');
    quarry.state.x = locked.tx;
    quarry.state.z = locked.tz + 2;
    quarry.state.jumpTime = JUMP_SECONDS / 2;
    staged.inside(jumper, 4 - 12, 16);
    staged.inside(stander, 4 + 12, 16);
    const impact = untilHit(staged);
    const [landing] = ofKind(impact, 'bossHit');
    assert.deepEqual([landing.x, landing.z], [locked.tx, locked.tz], 'lands where it locked');
    assert.ok(!boss.boss!.airborne);
    const crater = hurtBy(impact, BossMove.MeteorDive);
    assert.deepEqual(crater.map((event) => event.v), [quarry.id], 'jumping does not save you from the crater');
    assert.equal(crater[0].dmg, Math.round(meteorDive.damage * bossDamageScale(3)));
    for (let ticks = 0; ticks < TICK_RATE * 3 && boss.boss!.ringActive; ticks += 1) {
      if (boss.boss!.ringRadius + meteorDive.ringSpeed / TICK_RATE >= 12 - PLAYER_RADIUS) jumper.state.jumpTime = JUMP_SECONDS / 2;
      staged.tick();
    }
    const ring = hurtBy(staged.events, BossMove.MeteorDive).filter((event) => event.v !== quarry.id);
    assert.deepEqual(ring.map((event) => event.v), [stander.id], 'the ring: the jumper clears it, the stander does not');
    assert.equal(ring[0].dmg, Math.round(meteorDive.ringDamage * bossDamageScale(3)));
    assert.equal(boss.mode, Mode.Recover, 'stuck in the crater');
  });

  it('Stack Overflow: still lands where it last aimed if its quarry leaves', () => {
    const staged = arena({ random: () => 0 });
    const { boss } = staged;
    const quarry = staged.join(0, 0);
    const other = staged.join(0, 0);
    staged.inside(quarry, 0, 20);
    staged.inside(other, 0, -4);
    boss.boss!.phase = 2;
    boss.boss!.ascended = true;
    onlyMove(boss, BossMove.MeteorDive);
    engage(staged, other);
    untilTell(staged);
    staged.tick(ticksOf(1.2));
    const aim = ofKind(staged.events, 'bossAim').at(-1)!;
    staged.world.removePlayer(quarry);
    const [landing] = ofKind(untilHit(staged), 'bossHit');
    assert.deepEqual([landing.x, landing.z], [aim.tx, aim.tz]);
  });

  it('Fork Bomb: orbs home on different fighters and split in two after 1.6 seconds', () => {
    const staged = arena();
    const { boss } = staged;
    const { forkBomb } = BOSS_MOVES;
    const ahead = staged.join(0, 0);
    const side = staged.join(0, 0);
    staged.inside(ahead, 0, 28);
    staged.inside(side, 20, 20);
    boss.boss!.phase = 2;
    boss.boss!.ascended = true;
    onlyMove(boss, BossMove.ForkBomb);
    engage(staged, ahead);
    untilTell(staged);
    const orbs = ofKind(untilHit(staged), 'bossShot');
    assert.equal(orbs.length, forkOrbCount(2));
    assert.deepEqual(new Set(orbs.map((orb) => orb.tg)), new Set([ahead.id, side.id]), 'each after a different fighter');
    for (const orb of orbs) {
      assert.equal(orb.f, BossShotForm.ForkOrb);
      assert.equal(orb.speed, forkBomb.orbSpeed);
      assert.equal(orb.r, forkBomb.orbRadius);
      assert.equal(orb.tr, Math.round(((forkBomb.orbTurnDegreesPerSecond * Math.PI) / 180) * 1000) / 1000);
    }
    const sideOrb = orbs.find((orb) => orb.tg === side.id)!;
    const startYaw = sideOrb.yaw;
    staged.tick(ticksOf(0.5));
    const flying = staged.world.bossShots.find((shot) => shot.id === sideOrb.id)!;
    const towardSide = Math.atan2(side.state.x - flying.x, side.state.z - flying.z);
    const yawNow = Math.atan2(flying.dirX, flying.dirZ);
    assert.ok(Math.abs(yawNow - towardSide) < Math.abs(startYaw - towardSide), 'it turned toward its fighter');
    staged.tick(ticksOf(forkBomb.forkAfterSeconds - 0.5) + 1);
    const splits = ofKind(staged.events, 'bossShotEnd').filter((end) => end.fk === 1);
    assert.equal(splits.length, forkOrbCount(2), 'each split');
    const shards = ofKind(staged.events, 'bossShot').filter((shot) => shot.f === BossShotForm.ForkShard);
    assert.equal(shards.length, forkOrbCount(2) * 2);
    for (const shard of shards) {
      assert.equal(shard.speed, forkBomb.shardSpeed);
      assert.equal(shard.range, forkBomb.shardRange);
      assert.equal(shard.tg, undefined, 'shards fly straight');
    }
    staged.tick(TICK_RATE * 3);
    assert.equal(staged.world.bossShots.length, 0, 'all gone at walls, the edge or their range');
  });

  it('Fork Bomb: an orb that reaches its fighter hits for its damage, and flies straight if they leave', () => {
    const staged = arena();
    const { boss } = staged;
    const player = staged.join(0, 0);
    const leaver = staged.join(0, 0);
    staged.inside(player, 0, 9);
    staged.inside(leaver, -15, 15);
    boss.boss!.phase = 2;
    boss.boss!.ascended = true;
    onlyMove(boss, BossMove.ForkBomb);
    engage(staged, player);
    untilTell(staged);
    untilHit(staged);
    staged.world.removePlayer(leaver);
    staged.tick(TICK_RATE * 2);
    const hurt = hurtBy(staged.events, BossMove.ForkBomb);
    assert.ok(hurt.some((event) => event.v === player.id && event.dmg === Math.round(BOSS_MOVES.forkBomb.damage * bossDamageScale(2))));
  });

  it('opens a fight with simple moves: the big ones wait a few seconds', () => {
    const staged = arena();
    const { boss } = staged;
    const player = staged.join(0, 0);
    staged.inside(player, 0, 15);
    staged.tick();
    assert.ok(boss.boss!.engaged);
    for (const move of [BossMove.GravityWell, BossMove.BinaryRain, BossMove.MeteorDive, BossMove.ForkBomb]) {
      assert.ok(boss.boss!.readyAt[move] >= staged.world.time + BOSS_FIGHT.openingSeconds - 0.1);
    }
  });
});

describe('a classroom of fighters', () => {
  it('runs a 50 player fight for a minute without throwing, within budget', () => {
    const staged = arena();
    const players = Array.from({ length: 50 }, (_, index) => {
      const player = staged.join(0, 0, { classId: (['duelist', 'juggernaut', 'arcanist', 'ranger'] as const)[index % 4] });
      const angle = (index / 50) * Math.PI * 2;
      staged.inside(player, Math.sin(angle) * (6 + (index % 5) * 4), Math.cos(angle) * (6 + (index % 5) * 4));
      return player;
    });
    const started = performance.now();
    let mostHealth = 0;
    for (let ticks = 0; ticks < TICK_RATE * 60; ticks += 1) {
      for (const [index, player] of players.entries()) {
        if (player.state.deadTime > 0) continue;
        const toX = staged.boss.x - player.state.x;
        const toZ = staged.boss.z - player.state.z;
        const yaw = Math.atan2(toX, toZ);
        staged.world.queueInput(player, input({ mx: Math.sin(yaw + 1.2), mz: Math.cos(yaw + 1.2), yaw, attack: (ticks + index) % 20 === 0 }));
      }
      staged.world.tick();
      staged.world.beginSnapshots();
      for (const player of players) staged.world.snapshotFor(player);
      staged.world.endSnapshots();
      mostHealth = Math.max(mostHealth, staged.boss.maxHealth);
      assert.ok(staged.world.bossShots.length <= MAX_BOSS_SHOTS);
      assert.ok((staged.boss.boss?.markCount ?? 0) <= MAX_BOSS_MARKS);
    }
    const perTick = (performance.now() - started) / (TICK_RATE * 60);
    assert.ok(perTick < 8, `${perTick.toFixed(2)} ms per tick`);
    assert.equal(mostHealth, bossMaxHealth(50), 'scaled for the crowd');
  });
});
