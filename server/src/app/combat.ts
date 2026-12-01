/**
 * The world's rules: applies players' inputs, lands their attacks, moves projectiles and runs
 * creatures, all from the server's own state. Clients send only intent (a move, a facing and
 * buttons) and nothing here reads damage, targets or positions from them. It knows nothing about
 * sockets or the database, which come in through WorldHooks.
 */
import {
  ARENA_FOG,
  arenaArrival,
  canEnterFog,
  fogWalkStart,
  FOG_WALK_SECONDS,
  gateAcross,
  gateAlong,
  isAtFogFromInside,
  isBossGrace,
  isInsideArena,
  type GateSpot,
} from '../../../shared/arena.js';
import {
  BOSS_FIGHT,
  BOSS_MOVES,
  bossDamageScale,
  BossMove,
  BossShotForm,
  CRITICAL_DAMAGE_MULTIPLIER,
  inCritWindow,
  packStance,
  packStunLeft,
  type BossMoveId,
  type BossShotFormId,
} from '../../../shared/boss.js';
import { CLASSES, isStatKey, MAX_STAT, type StatKey } from '../../../shared/classes.js';
import { collide, segmentBlocked } from '../../../shared/collision.js';
import {
  attackDamage,
  charged,
  chargedCount,
  chargeShare,
  CRITICAL_SECONDS,
  heavyDamage,
  heavyStagger,
  inMeleeArc,
  isFullCharge,
  staggerPower,
  RESPAWN_SECONDS,
  INTERACT_RANGE,
  WEAPON_STYLES,
  weaponFor,
  upgradeCost,
  type CrescentShape,
  type MeteorShape,
  type ProjectileShape,
  steerToward,
  type BeamHeavy,
  type BurstHeavy,
  type SweepHeavy,
  type VolleyHeavy,
  type WeaponStats,
} from '../../../shared/combat.js';
import { isHostile } from '../../../shared/creatures.js';
import {
  findGrace,
  GRACE_DISCOVER_RADIUS,
  GRACE_REST_RANGE,
  GRACE_SEATS,
  graceSeat,
  REST_COOLDOWN_SECONDS,
  REST_DANGER_RADIUS,
  TRAVEL_COOLDOWN_SECONDS,
  travelBlock,
} from '../../../shared/graces.js';
import { BOSS_GRACE_FALLBACK_ID, FOG_GATE } from '../../../shared/layout.js';
import { MAP } from '../../../shared/mapData.js';
import type { PartyAction } from '../../../shared/party.js';
import type { MapCamp, MapChest, MapGrace } from '../../../shared/mapTypes.js';
import {
  FLAG_ATTACK,
  FLAG_DODGE,
  FLAG_HEAVY,
  FLAG_HEAVY_HOLD,
  FLAG_INTERACT,
  FLAG_JUMP,
  FLAG_POTION,
  FLAG_RUN,
  flagsValid,
  packSnapshot,
  type DuelAction,
  type DuelStatus,
  type GameEvent,
  type PlayerInfo,
  type RefusalReason,
  type ServerMessage,
} from '../../../shared/protocol.js';
import {
  attackMomentThisStep,
  createState,
  criticalImpactThisStep,
  deriveStats,
  HEAVY_NONE,
  isInvulnerable,
  MAX_POTIONS,
  PLAYER_RADIUS,
  STAGGER_SECONDS,
  STARTING_POTIONS,
  stepPlayer,
  TICK_DT,
  type Derived,
  type SimInput,
  type SimState,
} from '../../../shared/sim.js';
import { BossArena } from './arena.js';
import { parsePartyAction, PartySystem, type PartyBattle } from './parties.js';
import { Creature, CreatureField, Mode, type CreatureTarget } from './creatures.js';

export const MAX_QUEUED_INPUTS = 30;
// A client may run slightly ahead to catch up after lag, but can't move faster over time.
export const MAX_INPUT_BUDGET = 8;
// Far above anything a real client sends, and small enough that the maths can't overflow.
const MAX_INPUT_AXIS = 8;
const MAX_INPUT_YAW = 1000;
/**
 * Timers run only as inputs arrive, so stopping sending in the middle of a dodge would freeze its
 * safe frames for good. Past this many ticks behind, the server steps a busy player by itself.
 */
const MAX_TICKS_BEHIND = 6;

const POISE_RESET_SECONDS = 3;
/** Your hit earns you a share of the loot if it's this recent. */
const LOOT_WINDOW_SECONDS = 20;
const PROJECTILE_RADIUS = 0.25;
/** So a meteor can't land inside a wall, where nothing could be reached from the impact. */
const METEOR_CLEARANCE = 0.3;
const RESPAWN_SCATTER = 3;
const CHEST_RETRY_SECONDS = 2;
const CREATURES_PER_SNAPSHOT = 40;
const CREATURE_VIEW_RADIUS = 90;
const EVENT_VIEW_RADIUS = 70;
const EVENTS_PER_SNAPSHOT = 32;
/** Most boss projectiles in the air at once. A launch past this is skipped. */
export const MAX_BOSS_SHOTS = 18;
/** Pressing interact at the mist from inside says "sealed" at most this often. */
const SEALED_NOTICE_SECONDS = 1;
/** A 'too_soon' refusal is sent at most this often per player, however fast the presses come. */
const NOTICE_SECONDS = 1;
/**
 * Menu actions (travel, stand, upgrade, aim) per player: a bucket of ACTION_TOKENS refilling ACTION_TOKENS a second.
 * Aiming is sent whenever the lock changes, so it costs a quarter. An action with no token left is dropped.
 */
const ACTION_TOKENS = 8;
const AIM_ACTION_COST = 0.25;
/** A burst heavy's centre is pulled out of walls by this much, like a meteor's spot. */
const HEAVY_CLEARANCE = 0.3;
/** Step for walking a heavy's reach out to the first wall. */
const HEAVY_WALL_STEP = 0.25;
/** These only matter for someone standing still, so checking a few times a second is plenty. */
const DISCOVER_CHECK_TICKS = 6;
const DANGER_CHECK_TICKS = 15;
const FIRST_BLOOD_KILLS = 1;
const BEAST_HUNTER_KILLS = 10;
/** A boss fight is long, so anyone who hit it in the last minute shares the loot. */
const BOSS_LOOT_WINDOW_SECONDS = 60;
/** Given for helping defeat Hartlof The Bull. The row is in migrations/004_bull_boss.sql (described again in 005 and 007). */
export const BOSS_ACHIEVEMENT = 'bull_slayer';

/** SimInput plus the one button that isn't part of movement prediction. */
export interface ServerInput extends SimInput {
  interact: boolean;
}

/** Stands in for an input that didn't come. A NaN yaw leaves the facing alone. */
const NO_INPUT: ServerInput = {
  seq: 0,
  mx: 0,
  mz: 0,
  yaw: Number.NaN,
  run: false,
  dodge: false,
  attack: false,
  potion: false,
  jump: false,
  interact: false,
};

export function parseInput(raw: unknown): ServerInput | null {
  if (typeof raw !== 'string') return null;
  let message: unknown;
  try {
    message = JSON.parse(raw);
  } catch {
    return null;
  }
  const data = (message as { t?: unknown; d?: unknown } | null)?.d;
  if ((message as { t?: unknown } | null)?.t !== 'i' || !Array.isArray(data) || data.length !== 5) return null;
  const [seq, mx, mz, yaw, flags] = data as number[];
  if (![seq, mx, mz, yaw, flags].every(Number.isFinite)) return null;
  // Finite isn't enough: values like 1e308 overflow to NaN inside the simulation.
  if (!Number.isSafeInteger(seq) || seq < 0) return null;
  if (Math.abs(mx) > MAX_INPUT_AXIS || Math.abs(mz) > MAX_INPUT_AXIS || Math.abs(yaw) > MAX_INPUT_YAW) return null;
  // A mask check, not a range: 64 is outside the contract even though it is smaller than MAX_FLAGS.
  if (!flagsValid(flags)) return null;
  const input: ServerInput = {
    seq,
    mx,
    mz,
    yaw,
    run: (flags & FLAG_RUN) !== 0,
    dodge: (flags & FLAG_DODGE) !== 0,
    attack: (flags & FLAG_ATTACK) !== 0,
    potion: (flags & FLAG_POTION) !== 0,
    jump: (flags & FLAG_JUMP) !== 0,
    interact: (flags & FLAG_INTERACT) !== 0,
  };
  // Only present when set, so an input without the heavy button looks exactly as it always has.
  if ((flags & FLAG_HEAVY) !== 0) input.heavy = true;
  if ((flags & FLAG_HEAVY_HOLD) !== 0) input.heavyHold = true;
  return input;
}

/** Something a player asked for that isn't movement. Everything is checked again when it's carried out. */
export type PlayerAction = PartyAction | DuelAction | { t: 'upgrade'; stat: StatKey } | { t: 'travel'; grace: number } | { t: 'stand' } | { t: 'aim'; c: number };

/** Null for anything that isn't exactly one of these. Only the fixed fields are read. */
export function parseAction(raw: unknown): PlayerAction | null {
  if (typeof raw !== 'string') return null;
  let message: unknown;
  try {
    message = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof message !== 'object' || message === null || Array.isArray(message)) return null;
  const fields = message as Record<string, unknown>;
  const { t, stat, grace, c, player, id, accept } = fields;
  if (t === 'party') return parsePartyAction(fields);
  if (t === 'challenge') return typeof player === 'number' && Number.isSafeInteger(player) && player > 0 ? { t, player } : null;
  if ((t === 'duelReply' || t === 'duelCancel') && typeof id === 'number' && Number.isSafeInteger(id) && id > 0) {
    if (t === 'duelCancel') return { t, id };
    if (typeof accept === 'boolean') return { t, id, accept };
  }
  if (t === 'upgrade') return isStatKey(stat) ? { t, stat } : null;
  if (t === 'travel') return Number.isSafeInteger(grace) && (grace as number) > 0 ? { t, grace: grace as number } : null;
  if (t === 'stand') return { t };
  if (t === 'aim') return Number.isSafeInteger(c) && (c as number) >= 0 ? { t, c: c as number } : null;
  return null;
}

export interface PlayerSetup {
  /** The account, from the verified session. Only ever used as a key on the server. */
  userId: string;
  /** Which of the account's saves this player is. Read from the database, never from the browser. */
  slot: number;
  info: PlayerInfo;
  dust: number;
  enemies: number;
  animals: number;
  chests: readonly number[];
  /** Graces this save has lit. */
  graces: readonly number[];
  /** Where this save last rested, if anywhere. */
  respawnGrace: number | null;
  achievements: readonly string[];
}

export interface WorldPlayer extends CreatureTarget {
  /** The creature the browser says it's locked on to, or 0. Checked again at every cast. */
  aimCreature: number;
  /** The party battle at attack windup, so countdown swings cannot land as PvP hits. */
  partyAttackId?: number;
  userId: string;
  slot: number;
  info: PlayerInfo;
  state: SimState;
  derived: Derived;
  weapon: WeaponStats;
  styleIndex: number;
  damage: number;
  stagger: number;
  inputs: ServerInput[];
  budget: number;
  ticksBehind: number;
  lastSeq: number;
  newestSeq: number;
  dust: number;
  enemies: number;
  animals: number;
  /** Opened, or being opened right now. */
  chests: Set<number>;
  chestRetryAt: number;
  graces: Set<number>;
  respawnGrace: number | null;
  /** Which seat at the grace, while state.resting says they're sitting. */
  seat: number;
  /** An upgrade is on its way to the database, so another can't be priced until it's back. */
  upgrading: boolean;
  achievements: Set<string>;
  selfChanged: boolean;
  eventsSeen: number;
  /** The boss this player's critical is on, while state.criticalTime runs. Only the server sets it. */
  critTarget: Creature | null;
  /** World time before which pressing interact at the mist from inside says nothing more. */
  sealedNoticeAt: number;
  /** World time before which another travel is refused 'too_soon'. */
  travelReadyAt: number;
  /** World time before which sitting down again is refused 'too_soon'. */
  restReadyAt: number;
  /** World time before which another 'too_soon' notice is not sent. */
  noticeAt: number;
  /** handleAction's token bucket, refilled by world time since actionTokensAt. */
  actionTokens: number;
  actionTokensAt: number;
}

/** How the world reaches everything outside it. */
export interface WorldHooks {
  /** Sends to this player only. */
  send(player: WorldPlayer, message: ServerMessage): void;
  /** Adds to saved totals. Doesn't wait. */
  credit(
    player: WorldPlayer,
    delta: { dust?: number; enemies?: number; animals?: number; deaths?: number; bossKills?: number; bossDamage?: number },
  ): void;
  /** Resolves true if this account hadn't opened it before. */
  openChest(player: WorldPlayer, chest: MapChest): Promise<boolean>;
  /** Resolves true if the achievement is new. */
  unlock(player: WorldPlayer, achievement: string): Promise<boolean>;
  /** Saves a newly lit grace on this player's save. */
  discoverGrace(player: WorldPlayer, grace: MapGrace): Promise<void>;
  /** Saves where this save comes back after dying. */
  saveRespawn(player: WorldPlayer, grace: MapGrace): Promise<void>;
  /** Spends the dust and raises the stat in one statement. Resolves false if the database says it can't be done. */
  upgradeStat(player: WorldPlayer, stat: StatKey, cost: number): Promise<boolean>;
}

/** The parts of the map the rules read. Tests can stage their own, and it can't be set from outside. */
export interface WorldConfig {
  spawn: { x: number; z: number; radius: number };
  camps: readonly MapCamp[];
  chests: readonly MapChest[];
  graces: readonly MapGrace[];
  random?: () => number;
}

const LOAD_TEST_KINDS = ['wolf', 'deer', 'stag', 'fox', 'bull'];
const LOAD_TEST_CAMP_SIZE = 5;
// Inside the spawn clearing, so the load test's camps sit on open ground near the players.
const LOAD_TEST_RING = 18;
const LOAD_TEST_MAX_CREATURES = 1000;

/**
 * For server/loadtest.cjs only, since the map has far fewer creatures than the server must handle.
 * Adds camps in a ring around the spawn until the world has this many. Any bad value adds nothing.
 */
export function withLoadTestCreatures(config: WorldConfig, total: number): WorldConfig {
  if (!Number.isInteger(total) || total > LOAD_TEST_MAX_CREATURES) return config;
  let missing = total - config.camps.reduce((sum, camp) => sum + camp.count, 0);
  if (missing <= 0) return config;
  const camps = [...config.camps];
  const added = Math.ceil(missing / LOAD_TEST_CAMP_SIZE);
  for (let index = 0; index < added; index += 1) {
    const angle = (index / added) * Math.PI * 2;
    camps.push({
      kind: LOAD_TEST_KINDS[index % LOAD_TEST_KINDS.length],
      x: config.spawn.x + Math.cos(angle) * LOAD_TEST_RING,
      z: config.spawn.z + Math.sin(angle) * LOAD_TEST_RING,
      count: Math.min(missing, LOAD_TEST_CAMP_SIZE),
      radius: 8,
    });
    missing -= LOAD_TEST_CAMP_SIZE;
  }
  return { ...config, camps };
}

interface Duel {
  id: number;
  challenger: WorldPlayer;
  recipient: WorldPlayer;
  expires: number;
  active: boolean;
}

type PvpBattle = Duel | PartyBattle;

const DUEL_CHALLENGE_SECONDS = 30;
const NO_PVP_TARGETS: readonly WorldPlayer[] = [];

interface Projectile {
  battle?: PvpBattle;
  cutPlayers?: Set<WorldPlayer>;
  id: number;
  owner: WorldPlayer;
  x: number;
  z: number;
  dirX: number;
  dirZ: number;
  remaining: number;
  shape: ProjectileShape;
  damage: number;
  stagger: number;
  styleIndex: number;
  /** A homing shot's quarry. Null once it's dead, and the shot flies straight from there. */
  target: Creature | null;
  /** Radians a homing shot may turn each tick. */
  turnPerTick: number;
  crescent: CrescentShape | null;
  /** Creatures a crescent has already cut, or that the swing behind it already hit. */
  cut: Set<Creature> | null;
  hits: number;
  /** The HeavyId that set it off, or -1 for an ordinary attack. Its hits carry it ('hit'.hv). */
  heavy: number;
  /** The heavy that set it off was fully charged ('hit'.fc). */
  full: boolean;
}

interface Meteor {
  battle?: PvpBattle;
  id: number;
  owner: WorldPlayer;
  x: number;
  z: number;
  landsAtTick: number;
  shape: MeteorShape;
  damage: number;
  stagger: number;
  styleIndex: number;
}

/**
 * A boss projectile: a Bit Bolt, a Fork Bomb orb or one of its shards. Only ever hurts fighters, so it's kept apart
 * from players' shots. Its numbers are copied in at launch, already scaled.
 */
interface BossShot {
  id: number;
  boss: Creature;
  form: BossShotFormId;
  x: number;
  z: number;
  dirX: number;
  dirZ: number;
  speed: number;
  remaining: number;
  radius: number;
  damage: number;
  move: BossMoveId;
  /** The fighter a fork orb homes in on, or null to fly straight. */
  target: WorldPlayer | null;
  /** Radians it may turn each tick toward its target. */
  turnPerTick: number;
  /** Seconds since launch. */
  age: number;
  /** A fork orb splits at this age; Infinity for the rest. */
  forkAt: number;
}

interface QueuedEvent {
  text: string;
  x: number;
  z: number;
  /** The player it's about, who always gets it wherever they are. 0 for no one. */
  about: number;
  /** Counts up, so each player gets each event once whenever their snapshot goes out. */
  order: number;
  tick: number;
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

export class World {
  readonly players: WorldPlayer[] = [];
  readonly field: CreatureField;
  readonly projectiles: Projectile[] = [];
  readonly meteors: Meteor[] = [];
  readonly bossShots: BossShot[] = [];
  /** Who is in the boss fight, worked out every tick. */
  readonly arena: BossArena;
  time = 0;
  tickNumber = 0;

  private random: () => number;
  private nextPlayerId = 1;
  private nextDuelId = 1;
  private duels = new Map<WorldPlayer, Duel>();
  private readonly parties: PartySystem;
  private nextProjectileId = 1;
  private events: QueuedEvent[] = [];
  private eventCount = 0;
  private snapshotList = '[]';
  private snapshotStamp = 0;
  private scratch: Creature[] = [];
  private readonly steered = { x: 0, z: 1 };
  /** A heavy's working point: a burst's centre walked out to the first wall. Reused, so a heavy allocates no point. */
  private readonly heavySpot = { x: 0, z: 0, dirX: 0, dirZ: 1 };
  private scratchDistance = new Map<Creature, number>();
  private nearCreatures: Creature[] = [];
  private nearDistances: number[] = [];
  /** The boss health bar for this round of snapshots, or '' when there's none to show. */
  private bossBar = '';
  /** ',"r":N' while the boss is down, for players near its arena, or ''. */
  private bossTimer = '';
  private bossTimerX = 0;
  private bossTimerZ = 0;
  /** The grace inside the boss's arena, if the map has one. */
  private readonly bossGrace: MapGrace | null;
  private readonly gateSpot: GateSpot = { x: 0, z: 0, yaw: 0 };

  constructor(
    private hooks: WorldHooks,
    private config: WorldConfig = MAP,
  ) {
    this.random = config.random ?? Math.random;
    // eslint-disable-next-line @typescript-eslint/no-this-alias
    const world = this;
    this.field = new CreatureField(
      config.camps,
      config.graces,
      {
        players: this.players,
        // The arena is made just below; the field only asks for fighters once the world ticks.
        get fighters() {
          return world.arena.fighters;
        },
        isFighter: (target) => this.arena.isFighter(target),
        bite: (creature, target) => this.bite(creature, target as WorldPlayer),
        bossHurt: (boss, target, move, damage, fromX, fromZ, knock) =>
          this.hurt(boss, target as WorldPlayer, damage, fromX, fromZ, move, knock),
        bossShot: (boss, x, z, yaw, form, target) => this.launchBossShot(boss, x, z, yaw, form, target as WorldPlayer | null),
        clearBossShots: (boss) => this.clearBossShots(boss),
        emit: (event, x, z, about) => this.emit(event, x, z, about),
      },
      this.random,
    );
    this.arena = new BossArena(this.players, this.field);
    this.parties = new PartySystem({
      findPlayer: (id) => this.players.find((player) => player.id === id),
      send: (player, update) => this.hooks.send(player, update),
      refuse: (player, reason) => this.refuse(player, reason),
      canFight: (player) => this.pvpEligible(player) && !this.duels.has(player),
      canJoin: (player, members) => {
        const duel = this.duels.get(player);
        return !duel || !members.includes(this.duelPeer(duel, player));
      },
    });
    this.bossGrace = config.graces.find(isBossGrace) ?? null;
  }

  addPlayer(setup: PlayerSetup): WorldPlayer {
    const { classId, appearance, stats } = setup.info;
    const weapon = weaponFor(classId, appearance.variant);
    const derived = deriveStats(stats, weapon);
    // A save that has rested somewhere starts there. The save holds an id, so a stale one just means the spawn.
    const rested = setup.respawnGrace === null ? undefined : findGrace(this.config.graces, setup.respawnGrace);
    // The boss's own grace is only a way back while the boss is down; otherwise it's just outside the gate (R10).
    const restedHome = rested ? this.usableHome(rested) : undefined;
    const home = restedHome ? { x: restedHome.x, z: restedHome.z, radius: RESPAWN_SCATTER } : this.config.spawn;
    const angle = this.random() * Math.PI * 2;
    const distance = Math.sqrt(this.random()) * home.radius;
    const state = createState(home.x + Math.cos(angle) * distance, home.z + Math.sin(angle) * distance, derived);
    collide(state, PLAYER_RADIUS);
    const id = this.nextPlayerId++;
    const player: WorldPlayer = {
      id,
      userId: setup.userId,
      slot: setup.slot,
      info: { ...setup.info, id },
      state,
      derived,
      weapon,
      styleIndex: WEAPON_STYLES.indexOf(weapon.style),
      damage: attackDamage(weapon, stats),
      stagger: staggerPower(weapon, stats),
      aimCreature: 0,
      inputs: [],
      budget: MAX_INPUT_BUDGET,
      ticksBehind: 0,
      lastSeq: 0,
      newestSeq: 0,
      dust: setup.dust,
      enemies: setup.enemies,
      animals: setup.animals,
      chests: new Set(setup.chests),
      chestRetryAt: 0,
      graces: new Set(setup.graces),
      respawnGrace: rested ? rested.id : null,
      seat: 0,
      upgrading: false,
      achievements: new Set(setup.achievements),
      selfChanged: false,
      eventsSeen: this.eventCount,
      gone: false,
      attackers: 0,
      critTarget: null,
      sealedNoticeAt: 0,
      travelReadyAt: 0,
      restReadyAt: 0,
      noticeAt: 0,
      actionTokens: ACTION_TOKENS,
      actionTokensAt: this.time,
    };
    this.players.push(player);
    return player;
  }

  removePlayer(player: WorldPlayer): void {
    player.gone = true;
    const duel = this.duels.get(player);
    if (duel) this.endDuel(duel, 'disconnected');
    this.parties.disconnect(player);
    const index = this.players.indexOf(player);
    if (index >= 0) this.players.splice(index, 1);
  }

  queueInput(player: WorldPlayer, input: ServerInput): void {
    if (input.seq <= player.newestSeq) return;
    player.newestSeq = input.seq;
    if (player.inputs.length >= MAX_QUEUED_INPUTS) player.inputs.shift();
    player.inputs.push(input);
  }

  tick(): void {
    this.time += TICK_DT;
    this.tickNumber += 1;
    this.parties.tick(this.tickNumber);
    for (const player of this.players) {
      const duel = this.duels.get(player);
      if (duel && !duel.active && this.time >= duel.expires) this.endDuel(duel, 'expired');
      this.runPlayer(player);
      if (this.tickNumber % DISCOVER_CHECK_TICKS === 0) this.discoverNearby(player);
      if (this.tickNumber % DANGER_CHECK_TICKS === 0) this.checkRestDanger(player);
    }
    this.moveProjectiles();
    this.moveBossShots();
    this.landMeteors();
    this.field.step(this.tickNumber);
    // Who is in the boss fight, from where everyone ended up this tick. It also sets everyone's arena bits.
    this.arena.step();
    for (const player of this.players) {
      const duel = this.duels.get(player);
      if (duel && (player.state.fogTime > 0 || this.arena.isFighter(player))) this.endDuel(duel, 'cancelled');
      if (!player.selfChanged) continue;
      player.selfChanged = false;
      this.hooks.send(player, { t: 'self', dust: player.dust, kills: player.enemies + player.animals });
    }
  }

  /* Players. */

  private runPlayer(player: WorldPlayer): void {
    player.budget = Math.min(MAX_INPUT_BUDGET, player.budget + 1);
    player.ticksBehind += 1;
    while (player.budget >= 1 && player.inputs.length > 0) {
      const input = player.inputs.shift()!;
      player.budget -= 1;
      // Coming back after a pause while nothing was running owes nothing.
      if (player.ticksBehind > MAX_TICKS_BEHIND && !this.isBusy(player)) player.ticksBehind = 0;
      this.stepOnce(player, input);
      player.lastSeq = input.seq;
      player.ticksBehind = Math.max(0, player.ticksBehind - 1);
    }
    if (player.ticksBehind > MAX_TICKS_BEHIND) {
      if (this.isBusy(player)) {
        while (player.ticksBehind > MAX_TICKS_BEHIND) {
          this.stepOnce(player, NO_INPUT);
          player.ticksBehind -= 1;
        }
      } else {
        // No inputs are coming, so other players shouldn't see this one walking on the spot.
        player.state.moving = 0;
        player.ticksBehind = MAX_TICKS_BEHIND + 1;
      }
    }
    // These run with or without inputs, so a hidden browser tab still dies and comes back.
    const { state } = player;
    if (state.deadTime > 0) {
      state.deadTime -= TICK_DT;
      if (state.deadTime <= 0) this.respawn(player);
    }
  }

  private isBusy({ state }: WorldPlayer): boolean {
    return (
      state.dodgeTime > 0 ||
      state.attackTime > 0 ||
      state.staggerTime > 0 ||
      state.drinkTime > 0 ||
      state.jumpTime > 0 ||
      state.criticalTime > 0 ||
      // So a silent browser is still walked through the mist by the server.
      state.fogTime > 0
    );
  }

  /** One step of the shared movement rules, firing the attack at the exact step it reaches its hit moment. */
  private stepOnce(player: WorldPlayer, input: ServerInput): void {
    const { state, derived } = player;
    // Attacking a stunned boss from its window becomes a critical in place of a swing, from either button. Once it
    // starts, criticalTime makes stepPlayer ignore the press, so no heavy begins under it.
    if (input.attack || input.heavy) this.tryStartCritical(player);
    const attackBefore = state.attackTime;
    const attackCountBefore = state.attackCount;
    const heavyBefore = state.heavy;
    const potionsBefore = state.potions;
    const criticalBefore = state.criticalTime;
    // stepPlayer ignores input during a critical and applies its travel when it ends.
    stepPlayer(state, input, derived);
    if (state.attackCount !== attackCountBefore) player.partyAttackId = this.parties.combatFor(player)?.id;
    if (state.potions < potionsBefore) {
      this.emit({ k: 'drink', v: player.id }, state.x, state.z, player.id);
    }
    // A heavy runs on attackTime too, so it must never fire the light attack as it passes that moment.
    const moment = attackMomentThisStep(attackBefore, heavyBefore, state, derived);
    if (moment === 'light' && state.deadTime <= 0) this.fireAttack(player);
    else if (moment === 'heavy' && state.deadTime <= 0) this.fireHeavy(player);
    if (criticalBefore > 0) {
      if (criticalImpactThisStep(criticalBefore, state.criticalTime)) this.landCritical(player);
      if (state.criticalTime <= 0) player.critTarget = null;
      return;
    }
    if (!input.interact || state.deadTime > 0 || state.fogTime > 0) return;
    // The fog gate comes first, then a chest in reach, so that resting nearby can't get in the way of opening it.
    if (this.tryEnterFog(player) || this.trySealedNotice(player)) return;
    if (!this.tryOpenChest(player)) this.tryRest(player);
  }

  /* The fog gate. The sim makes the mist solid and walks people through it; only the server starts a walk. */

  /**
   * Starts a walk in through the mist for a player standing in front of it, free to act, while the boss lives.
   * Their place comes from the server's own state: the start line in front of where they already stand.
   */
  private tryEnterFog(player: WorldPlayer): boolean {
    const { state } = player;
    if (player.gone || state.deadTime > 0 || state.resting > 0 || this.isBusy(player)) return false;
    if (!this.arena.bossAlive || !canEnterFog(state.x, state.z)) return false;
    if (this.parties.committed(player)) {
      if (this.time >= player.sealedNoticeAt) {
        player.sealedNoticeAt = this.time + SEALED_NOTICE_SECONDS;
        this.refuse(player, 'party_battle_in_progress');
      }
      return true;
    }
    const spot = fogWalkStart(state.x, state.z, this.gateSpot);
    state.x = spot.x;
    state.z = spot.z;
    state.yaw = spot.yaw;
    state.fogTime = FOG_WALK_SECONDS;
    state.dodgeTime = 0;
    state.attackTime = 0;
    state.heavy = HEAVY_NONE;
    state.charge = 0;
    state.drinkTime = 0;
    state.jumpTime = 0;
    state.staggerTime = 0;
    state.knockX = 0;
    state.knockZ = 0;
    state.pullTime = 0;
    state.moving = 0;
    this.emit({ k: 'fogEnter', v: player.id, x: round2(spot.x), z: round2(spot.z) }, spot.x, spot.z, player.id);
    return true;
  }

  /** A fighter pushing at the mist from inside is told it won't let them out. Uses up the press either way. */
  private trySealedNotice(player: WorldPlayer): boolean {
    const { state } = player;
    if (!this.arena.isFighter(player) || !isAtFogFromInside(state.x, state.z)) return false;
    if (this.time >= player.sealedNoticeAt) {
      player.sealedNoticeAt = this.time + SEALED_NOTICE_SECONDS;
      this.refuse(player, 'fog_sealed');
    }
    return true;
  }

  /** True while the mist is up and a straight move from one point to the other passes through it. */
  private crossesMist(fromX: number, fromZ: number, toX: number, toZ: number): number {
    if (!this.arena.bossAlive) return -1;
    const before = gateAlong(fromX, fromZ);
    const after = gateAlong(toX, toZ);
    if ((before > 0 && after > 0) || (before < 0 && after < 0) || before === after) return -1;
    const share = before / (before - after);
    const across = gateAcross(fromX + (toX - fromX) * share, fromZ + (toZ - fromZ) * share);
    return across >= -FOG_GATE.halfWidth && across <= FOG_GATE.halfWidth ? share : -1;
  }

  private respawn(player: WorldPlayer): void {
    const { state, derived } = player;
    const home = this.homeFor(player);
    const homeX = home.x;
    const homeZ = home.z;
    const angle = this.random() * Math.PI * 2;
    state.x = homeX + Math.cos(angle) * RESPAWN_SCATTER;
    state.z = homeZ + Math.sin(angle) * RESPAWN_SCATTER;
    collide(state, PLAYER_RADIUS);
    state.health = derived.maxHealth;
    state.stamina = derived.maxStamina;
    state.magic = derived.maxMagic;
    state.potions = Math.max(state.potions, STARTING_POTIONS);
    state.deadTime = 0;
    state.regenDelay = 0;
    this.emit({ k: 'respawn', v: player.id }, state.x, state.z, player.id);
  }

  /**
   * Where a rested grace brings someone back. The boss's own grace only does while the boss is down (R10): while it
   * lives that is Mistgate Vigil, just outside the gate, so nobody reappears inside a fight.
   */
  private usableHome(grace: MapGrace): MapGrace | undefined {
    if (!isBossGrace(grace) || !this.arena.bossAlive) return grace;
    return findGrace(this.config.graces, BOSS_GRACE_FALLBACK_ID);
  }

  /** The last grace rested at, then the nearest one this save has lit, then the nearest of all, then the spawn. */
  private homeFor(player: WorldPlayer): { x: number; z: number } {
    const { graces, spawn } = this.config;
    const { state } = player;
    const rested = player.respawnGrace === null ? undefined : findGrace(graces, player.respawnGrace);
    const restedHome = rested ? this.usableHome(rested) : undefined;
    if (restedHome) return restedHome;
    const bossUp = this.arena.bossAlive;
    const usable = graces.filter((grace) => !(bossUp && isBossGrace(grace)));
    const lit = usable.filter((grace) => player.graces.has(grace.id));
    let home: { x: number; z: number } = spawn;
    let best = Infinity;
    for (const grace of lit.length > 0 ? lit : usable) {
      const squared = (grace.x - state.x) ** 2 + (grace.z - state.z) ** 2;
      if (squared < best) {
        best = squared;
        home = grace;
      }
    }
    return home;
  }

  private kill(player: WorldPlayer): void {
    const { state } = player;
    state.resting = 0;
    state.health = 0;
    state.deadTime = RESPAWN_SECONDS;
    state.attackTime = 0;
    state.heavy = HEAVY_NONE;
    state.charge = 0;
    state.dodgeTime = 0;
    state.drinkTime = 0;
    state.staggerTime = 0;
    state.knockX = 0;
    state.knockZ = 0;
    state.moving = 0;
    state.criticalTime = 0;
    state.pullTime = 0;
    player.critTarget = null;
    const duel = this.duels.get(player);
    if (duel) this.endDuel(duel, 'cancelled', duel.active ? player : undefined);
    this.parties.defeat(player);
    this.hooks.credit(player, { deaths: 1 });
    this.emit({ k: 'death', v: player.id }, state.x, state.z, player.id);
  }

  /** A creature's strike connected, if the player isn't dead or in the safe frames of a dodge. */
  private bite(creature: Creature, player: WorldPlayer): void {
    this.hurt(creature, player, creature.kind.damage, creature.x, creature.z, -1);
  }

  /**
   * Every creature's blow lands here, bites and boss moves alike, so stagger, knockback, death and events
   * follow one set of rules. move is a BossMove id, or -1 for a bite. knock scales the knockback: the knock
   * direction's length, which the sim moves at knock x KNOCKBACK_SPEED, so prediction agrees from the snapshot.
   * True if it landed.
   */
  private hurt(
    creature: Creature,
    player: WorldPlayer,
    damage: number,
    fromX: number,
    fromZ: number,
    move: BossMoveId | -1,
    knock = 1,
  ): boolean {
    const { state } = player;
    const event: GameEvent =
      move < 0
        ? { k: 'bite', c: creature.id, v: player.id, x: round2(state.x), z: round2(state.z), dmg: damage }
        : { k: 'bossDmg', c: creature.id, m: move, v: player.id, dmg: damage };
    return this.damagePlayer(player, damage, fromX, fromZ, creature.yaw, event, knock);
  }

  private damagePlayer(
    player: WorldPlayer, damage: number, fromX: number, fromZ: number, yaw: number, event: GameEvent, knock = 1,
  ): boolean {
    const { state, derived } = player;
    if (state.deadTime > 0 || isInvulnerable(state, derived)) return false;
    // A blow always stands you up. The menu closes with it, on the player's own screen.
    if (state.resting > 0) this.interruptRest(player);
    state.health = Math.max(0, state.health - damage);
    this.emit(event, state.x, state.z, player.id);
    if (state.health <= 0) {
      this.kill(player);
      return true;
    }
    const dx = state.x - fromX;
    const dz = state.z - fromZ;
    const distance = Math.sqrt(dx * dx + dz * dz);
    // Never trust a knock that isn't a sane number: it would fling the player through the map.
    const scale = Number.isFinite(knock) && knock > 0 ? Math.min(knock, 4) : 1;
    state.knockX = (distance > 0 ? dx / distance : Math.sin(yaw)) * scale;
    state.knockZ = (distance > 0 ? dz / distance : Math.cos(yaw)) * scale;
    state.staggerTime = STAGGER_SECONDS;
    // Being knocked off balance interrupts a swing, a heavy or a roll already under way.
    state.attackTime = 0;
    state.heavy = HEAVY_NONE;
    state.charge = 0;
    state.dodgeTime = 0;
    return true;
  }

  /* Criticals. The boss's stun and who claimed it live in CreatureField; the player side lives here. */

  /**
   * Starts a critical if this player may: alive, free to act, and inside a stunned boss's window with a clear
   * line to it that nobody else has claimed. Everything is checked from the server's own state.
   */
  private tryStartCritical(player: WorldPlayer): boolean {
    const { state } = player;
    if (player.gone || state.deadTime > 0 || state.criticalTime > 0 || state.resting > 0) return false;
    if (state.attackTime > 0 || state.dodgeTime > 0 || state.staggerTime > 0) return false;
    // Only someone in the fight can land one (R14).
    if (!this.arena.isFighter(player)) return false;
    for (const boss of this.field.bosses) {
      if (!this.field.canBeCritted(boss)) continue;
      if (!inCritWindow(boss.x, boss.z, boss.yaw, state.x, state.z)) continue;
      if (segmentBlocked(state.x, state.z, boss.x, boss.z)) continue;
      // Costs no stamina or magic, and cancels whatever was left of a drink.
      state.criticalTime = CRITICAL_SECONDS;
      if (boss.x !== state.x || boss.z !== state.z) state.yaw = Math.atan2(boss.x - state.x, boss.z - state.z);
      state.attackTime = 0;
      state.heavy = HEAVY_NONE;
      state.charge = 0;
      state.dodgeTime = 0;
      state.drinkTime = 0;
      state.staggerTime = 0;
      state.knockX = 0;
      state.knockZ = 0;
      state.moving = 0;
      player.critTarget = boss;
      this.field.claimCritical(boss, player);
      const cls = CLASSES.findIndex((item) => item.id === player.info.classId);
      this.emit(
        {
          k: 'crit',
          by: player.id,
          c: boss.id,
          x: round2(state.x),
          z: round2(state.z),
          yaw: round2(state.yaw),
          w: player.info.appearance.variant,
          cls: Math.max(0, cls),
        },
        state.x,
        state.z,
        player.id,
      );
      return true;
    }
    return false;
  }

  /** The critical's one blow: big, past stance and poise, and it counts for loot like any other hit. */
  private landCritical(player: WorldPlayer): void {
    const boss = player.critTarget;
    if (!boss || !boss.alive || !this.field.isCritBy(boss, player) || !this.arena.isFighter(player)) return;
    this.field.markCritLanded(boss);
    const damage = player.damage * CRITICAL_DAMAGE_MULTIPLIER;
    const healthBefore = boss.health;
    boss.health = Math.max(0, boss.health - damage);
    boss.hitters.set(player, this.time);
    this.hooks.credit(player, { bossDamage: Math.round(healthBefore - boss.health) });
    const killed = boss.health <= 0;
    this.emit(
      { k: 'critHit', by: player.id, c: boss.id, x: round2(boss.x), z: round2(boss.z), dmg: damage, kill: killed ? 1 : 0 },
      boss.x,
      boss.z,
      player.id,
    );
    if (killed) {
      this.field.onDeath(boss);
      this.reward(boss);
    }
  }

  /* Attacks. */

  private fireAttack(player: WorldPlayer): void {
    const { weapon, state } = player;
    if (weapon.melee) {
      const { melee } = weapon;
      // A crescent starts where the swing ends, so it mustn't hit the same creature a second time.
      const swung = weapon.crescent ? new Set<Creature>() : null;
      const targets = this.scratch;
      const distances = this.scratchDistance;
      targets.length = 0;
      distances.clear();
      for (const creature of this.field.creatures) {
        if (!creature.alive || this.field.untouchable(creature)) continue;
        const dx = creature.x - state.x;
        const dz = creature.z - state.z;
        if (!inMeleeArc(dx, dz, state.yaw, melee, creature.kind.radius)) continue;
        targets.push(creature);
        distances.set(creature, dx * dx + dz * dz);
      }
      targets.sort((a, b) => distances.get(a)! - distances.get(b)!);
      let hits = 0;
      for (const creature of targets) {
        if (hits >= melee.maxTargets) break;
        // Weapons don't go through walls.
        if (segmentBlocked(state.x, state.z, creature.x, creature.z)) continue;
        this.hitCreature(creature, player, player.damage, player.stagger, player.styleIndex);
        swung?.add(creature);
        hits += 1;
      }
      let playerHits = 0;
      let cutPlayers: Set<WorldPlayer> | undefined;
      for (const target of this.pvpTargets(player, this.attackBattle(player))) {
        if (!inMeleeArc(target.state.x - state.x, target.state.z - state.z, state.yaw, melee, PLAYER_RADIUS) ||
          !this.hitOpponent(target, player.damage, state.x, state.z)) continue;
        if (weapon.crescent) (cutPlayers ??= new Set()).add(target);
        if (++playerHits >= melee.maxTargets) break;
      }
      if (hits === 0 && playerHits === 0) {
        this.emit(
          { k: 'swing', by: player.id, x: round2(state.x), z: round2(state.z), yaw: round2(state.yaw), style: player.styleIndex },
          state.x,
          state.z,
          player.id,
        );
      }
      if (weapon.crescent) this.launchCrescent(player, weapon.crescent, swung, cutPlayers);
    } else if (weapon.meteor) {
      this.castMeteor(player, weapon.meteor);
    } else if (weapon.projectile) {
      this.launchShot(player, weapon.projectile);
    }
  }

  private launchShot(player: WorldPlayer, shape: ProjectileShape): void {
    const { state } = player;
    const { homing } = shape;
    const target = homing ? this.aimTarget(player, homing.coneDegrees, homing.acquireRange, true) : null;
    const turn = homing ? (homing.turnDegreesPerSecond * Math.PI) / 180 : 0;
    const id = this.nextProjectileId++;
    this.projectiles.push({
      id,
      owner: player,
      battle: this.attackBattle(player),
      x: state.x,
      z: state.z,
      dirX: Math.sin(state.yaw),
      dirZ: Math.cos(state.yaw),
      remaining: shape.range,
      shape,
      damage: player.damage,
      stagger: player.stagger,
      styleIndex: player.styleIndex,
      target,
      turnPerTick: turn * TICK_DT,
      crescent: null,
      cut: null,
      hits: 0,
      heavy: -1,
      full: false,
    });
    this.emit(
      {
        k: 'shot',
        id,
        by: player.id,
        x: round2(state.x),
        z: round2(state.z),
        yaw: round2(state.yaw),
        speed: shape.speed,
        range: shape.range,
        style: player.styleIndex,
        ...(homing ? { form: 'homing' as const, target: target?.id ?? 0, turn: Math.round(turn * 1000) / 1000 } : {}),
      },
      state.x,
      state.z,
      player.id,
    );
  }

  private launchCrescent(player: WorldPlayer, shape: CrescentShape, swung: Set<Creature> | null, cutPlayers: Set<WorldPlayer> | undefined): void {
    const { state } = player;
    const id = this.nextProjectileId++;
    this.projectiles.push({
      id,
      owner: player,
      battle: this.attackBattle(player),
      x: state.x,
      z: state.z,
      dirX: Math.sin(state.yaw),
      dirZ: Math.cos(state.yaw),
      remaining: shape.range,
      shape,
      damage: Math.max(1, Math.round(player.damage * shape.damageShare)),
      stagger: player.stagger * shape.staggerShare,
      styleIndex: player.styleIndex,
      target: null,
      turnPerTick: 0,
      crescent: shape,
      cut: swung ?? new Set<Creature>(),
      cutPlayers,
      hits: 0,
      heavy: -1,
      full: false,
    });
    this.emit(
      {
        k: 'shot',
        id,
        by: player.id,
        x: round2(state.x),
        z: round2(state.z),
        yaw: round2(state.yaw),
        speed: shape.speed,
        range: shape.range,
        style: player.styleIndex,
        form: 'crescent',
        width: shape.width,
      },
      state.x,
      state.z,
      player.id,
    );
  }

  /* Heavy attacks (SPEC2.md section 3.4). Each runs once, at its hit moment, from the server's own state. */

  /**
   * A heavy attack reached its hit moment. The charge, the facing and the position are the server's own; the
   * browser only ever said the button was down. The 'heavy' event goes first, so effects play even on a miss.
   */
  private fireHeavy(player: WorldPlayer): void {
    const heavy = player.derived.heavy;
    if (!heavy || player.gone) return;
    const { state } = player;
    const share = chargeShare(heavy, state.charge);
    const full = isFullCharge(share);
    const damage = heavyDamage(heavy, player.damage, share);
    const power = heavyStagger(heavy, player.stagger, share);
    const dirX = Math.sin(state.yaw);
    const dirZ = Math.cos(state.yaw);
    // A beam's reach is worked out first, because its event says how far it went.
    const clear = heavy.kind === 'beam' ? this.beamReach(state.x, state.z, dirX, dirZ, charged(heavy.length, heavy.chargedLength, share)) : 0;
    const event: Extract<GameEvent, { k: 'heavy' }> = {
      k: 'heavy',
      by: player.id,
      h: heavy.id,
      x: round2(state.x),
      z: round2(state.z),
      yaw: round2(state.yaw),
      c: round2(share),
    };
    if (full) event.f = 1;
    if (heavy.kind === 'beam') event.l = round2(clear);
    this.emit(event, state.x, state.z, player.id);
    switch (heavy.kind) {
      case 'burst':
        this.heavyBurst(player, heavy, share, damage, power, full);
        break;
      case 'wave':
      case 'pierce':
        this.heavySweep(player, heavy, share, damage, power, full);
        break;
      case 'beam':
        this.heavyBeam(player, heavy, share, damage, power, full, clear);
        break;
      case 'volley':
        this.heavyVolley(player, heavy, share, damage, power, full);
        break;
      default:
        break;
    }
  }

  /** Bitquake and Cipher Whirl: everything round a point ahead (or round the attacker), walls sheltering. */
  private heavyBurst(player: WorldPlayer, heavy: BurstHeavy, share: number, damage: number, power: number, full: boolean): void {
    const { state } = player;
    const spot = this.heavySpot;
    spot.x = state.x;
    spot.z = state.z;
    spot.dirX = Math.sin(state.yaw);
    spot.dirZ = Math.cos(state.yaw);
    if (heavy.ahead > 0) {
      const aheadX = state.x + spot.dirX * heavy.ahead;
      const aheadZ = state.z + spot.dirZ * heavy.ahead;
      // Slammed into a wall it cracks the ground on this side of it, never behind it.
      if (segmentBlocked(state.x, state.z, aheadX, aheadZ)) {
        this.stopAtWall(spot, heavy.ahead);
      } else {
        spot.x = aheadX;
        spot.z = aheadZ;
      }
    }
    collide(spot, HEAVY_CLEARANCE);
    const centreX = spot.x;
    const centreZ = spot.z;
    const radius = charged(heavy.radius, heavy.chargedRadius, share);
    const max = chargedCount(heavy.maxTargets, heavy.chargedMaxTargets, share);
    this.hitPvpArea(player, this.attackBattle(player), damage, centreX, centreZ, radius, max);
    const targets = this.scratch;
    const distances = this.scratchDistance;
    targets.length = 0;
    distances.clear();
    for (const creature of this.field.creatures) {
      if (!creature.alive || this.field.untouchable(creature)) continue;
      const dx = creature.x - centreX;
      const dz = creature.z - centreZ;
      const squared = dx * dx + dz * dz;
      const limit = radius + creature.kind.radius;
      if (squared > limit * limit) continue;
      targets.push(creature);
      distances.set(creature, squared);
    }
    targets.sort((a, b) => distances.get(a)! - distances.get(b)!);
    let hits = 0;
    for (const creature of targets) {
      if (hits >= max) break;
      if (segmentBlocked(centreX, centreZ, creature.x, creature.z)) continue;
      this.hitCreature(creature, player, damage, power, player.styleIndex, heavy.id, full);
      hits += 1;
    }
  }

  /**
   * Crescent Bit and Piercing Bit: a band flying forward on the crescent path. No swing comes first, so the band
   * starts at the attacker and cuts whatever is at their feet on its first tick. Walls stop it; the mist swallows it.
   */
  private heavySweep(player: WorldPlayer, heavy: SweepHeavy, share: number, damage: number, power: number, full: boolean): void {
    const { state } = player;
    const shape: CrescentShape = {
      speed: heavy.speed,
      range: round2(charged(heavy.range, heavy.chargedRange, share)),
      splash: 0,
      maxTargets: chargedCount(heavy.maxTargets, heavy.chargedMaxTargets, share),
      width: round2(charged(heavy.width, heavy.chargedWidth, share)),
      damageShare: 1,
      staggerShare: 1,
    };
    const id = this.nextProjectileId++;
    this.projectiles.push({
      id,
      owner: player,
      battle: this.attackBattle(player),
      x: state.x,
      z: state.z,
      dirX: Math.sin(state.yaw),
      dirZ: Math.cos(state.yaw),
      remaining: shape.range,
      shape,
      damage,
      stagger: power,
      styleIndex: player.styleIndex,
      target: null,
      turnPerTick: 0,
      crescent: shape,
      cut: new Set<Creature>(),
      hits: 0,
      heavy: heavy.id,
      full,
    });
    const event: Extract<GameEvent, { k: 'shot' }> = {
      k: 'shot',
      id,
      by: player.id,
      x: round2(state.x),
      z: round2(state.z),
      yaw: round2(state.yaw),
      speed: shape.speed,
      range: shape.range,
      style: player.styleIndex,
      form: heavy.kind,
      width: shape.width,
      hv: heavy.id,
    };
    if (full) event.f = 1;
    this.emit(event, state.x, state.z, player.id);
  }

  /**
   * How far a beam reaches along a facing before the first wall, up to length, cut short at the mist while it
   * stands. One straight check covers the open case; only a blocked line is walked in small steps.
   */
  private beamReach(x: number, z: number, dirX: number, dirZ: number, length: number): number {
    let clear = length;
    if (segmentBlocked(x, z, x + dirX * length, z + dirZ * length)) {
      clear = 0;
      while (clear < length) {
        const next = Math.min(length, clear + HEAVY_WALL_STEP);
        if (segmentBlocked(x + dirX * clear, z + dirZ * clear, x + dirX * next, z + dirZ * next)) break;
        clear = next;
      }
    }
    const mist = this.crossesMist(x, z, x + dirX * clear, z + dirZ * clear);
    if (mist >= 0) clear *= mist;
    return clear;
  }

  /** Binary Lance: an instant line from the attacker, as long as its clear reach, hitting nearest first. */
  private heavyBeam(
    player: WorldPlayer,
    heavy: BeamHeavy,
    share: number,
    damage: number,
    power: number,
    full: boolean,
    clear: number,
  ): void {
    const { state } = player;
    const dirX = Math.sin(state.yaw);
    const dirZ = Math.cos(state.yaw);
    const halfWidth = charged(heavy.width, heavy.chargedWidth, share) / 2;
    const max = chargedCount(heavy.maxTargets, heavy.chargedMaxTargets, share);
    let playerHits = 0;
    for (const opponent of this.pvpTargets(player, this.attackBattle(player))) {
      if (this.hitOpponentInBand(opponent, damage, state.x, state.z, dirX, dirZ, clear, halfWidth) && ++playerHits >= max) break;
    }
    const targets = this.scratch;
    const distances = this.scratchDistance;
    targets.length = 0;
    distances.clear();
    for (const creature of this.field.creatures) {
      if (!creature.alive || this.field.untouchable(creature)) continue;
      const toX = creature.x - state.x;
      const toZ = creature.z - state.z;
      const { radius } = creature.kind;
      const along = toX * dirX + toZ * dirZ;
      if (along < -radius || along > clear + radius) continue;
      if (Math.abs(toX * dirZ - toZ * dirX) > halfWidth + radius) continue;
      targets.push(creature);
      distances.set(creature, along);
    }
    targets.sort((a, b) => distances.get(a)! - distances.get(b)!);
    let hits = 0;
    for (const creature of targets) {
      if (hits >= max) break;
      // From the point of the beam nearest it, so its edge can't reach round a wall the middle of it missed.
      const along = Math.max(0, Math.min(clear, distances.get(creature)!));
      if (segmentBlocked(state.x + dirX * along, state.z + dirZ * along, creature.x, creature.z)) continue;
      this.hitCreature(creature, player, damage, power, player.styleIndex, heavy.id, full);
      hits += 1;
    }
  }

  /**
   * Bit Swarm: a fan of homing bolts shared out among the creatures in front, the locked one first, then nearest.
   * With nothing to home on they fly straight out in the fan. At most chargedBolts (7) projectiles.
   */
  private heavyVolley(player: WorldPlayer, heavy: VolleyHeavy, share: number, damage: number, power: number, full: boolean): void {
    const { state, aimCreature } = player;
    const { shot } = heavy;
    const homing = shot.homing;
    const bolts = Math.max(1, Math.min(heavy.chargedBolts, chargedCount(heavy.bolts, heavy.chargedBolts, share)));
    const targets = this.scratch;
    const distances = this.scratchDistance;
    targets.length = 0;
    distances.clear();
    if (homing) {
      const sin = Math.sin(state.yaw);
      const cos = Math.cos(state.yaw);
      const edge = Math.cos((homing.coneDegrees * Math.PI) / 360);
      for (const creature of this.field.creatures) {
        if (!creature.alive || this.field.untouchable(creature)) continue;
        const dx = creature.x - state.x;
        const dz = creature.z - state.z;
        const squared = dx * dx + dz * dz;
        const reach = homing.acquireRange + creature.kind.radius;
        if (squared > reach * reach) continue;
        if (squared > 0.01 && (dx * sin + dz * cos) / Math.sqrt(squared) < edge) continue;
        if (segmentBlocked(state.x, state.z, creature.x, creature.z)) continue;
        targets.push(creature);
        // The browser's lock is only a preference among creatures that already qualify: it goes first.
        distances.set(creature, aimCreature !== 0 && creature.id === aimCreature ? -1 : squared);
      }
      targets.sort((a, b) => distances.get(a)! - distances.get(b)!);
    }
    const count = targets.length;
    const spread = (heavy.spreadDegrees * Math.PI) / 180;
    const turn = homing ? (homing.turnDegreesPerSecond * Math.PI) / 180 : 0;
    for (let index = 0; index < bolts; index += 1) {
      const yaw = state.yaw + (index - (bolts - 1) / 2) * spread;
      const target = count > 0 ? targets[index % count] : null;
      const id = this.nextProjectileId++;
      this.projectiles.push({
        id,
        owner: player,
        battle: this.attackBattle(player),
        x: state.x,
        z: state.z,
        dirX: Math.sin(yaw),
        dirZ: Math.cos(yaw),
        remaining: shot.range,
        shape: shot,
        damage,
        stagger: power,
        styleIndex: player.styleIndex,
        target,
        turnPerTick: turn * TICK_DT,
        crescent: null,
        cut: null,
        hits: 0,
        heavy: heavy.id,
        full,
      });
      const event: Extract<GameEvent, { k: 'shot' }> = {
        k: 'shot',
        id,
        by: player.id,
        x: round2(state.x),
        z: round2(state.z),
        yaw: round2(yaw),
        speed: shot.speed,
        range: shot.range,
        style: player.styleIndex,
        form: 'homing',
        target: target?.id ?? 0,
        turn: Math.round(turn * 1000) / 1000,
        hv: heavy.id,
      };
      if (full) event.f = 1;
      this.emit(event, state.x, state.z, player.id);
    }
  }

  private castMeteor(player: WorldPlayer, shape: MeteorShape): void {
    const { state } = player;
    // It comes from above, so a tree between you and the target doesn't stop you aiming at it.
    const cone = { reach: shape.castRange, arcDegrees: shape.coneDegrees, maxTargets: 1 };
    const opponent = this.pvpTargets(player, this.attackBattle(player)).find(({ state: target }) =>
      inMeleeArc(target.x - state.x, target.z - state.z, state.yaw, cone, PLAYER_RADIUS));
    const target = opponent?.state ?? this.aimTarget(player, shape.coneDegrees, shape.castRange, false);
    const spot = target
      ? { x: target.x, z: target.z }
      : { x: state.x + Math.sin(state.yaw) * shape.aheadDistance, z: state.z + Math.cos(state.yaw) * shape.aheadDistance };
    collide(spot, METEOR_CLEARANCE);
    const id = this.nextProjectileId++;
    this.meteors.push({
      id,
      owner: player,
      battle: this.attackBattle(player),
      x: spot.x,
      z: spot.z,
      landsAtTick: this.tickNumber + Math.max(1, Math.round(shape.delaySeconds / TICK_DT)),
      shape,
      damage: player.damage,
      stagger: player.stagger,
      styleIndex: player.styleIndex,
    });
    this.emit(
      {
        k: 'meteor',
        id,
        by: player.id,
        x: round2(spot.x),
        z: round2(spot.z),
        delay: shape.delaySeconds,
        radius: shape.radius,
        style: player.styleIndex,
      },
      spot.x,
      spot.z,
      player.id,
    );
  }

  /**
   * What a spell should go for: the creature the player has said they're locked on to if it really
   * is in front of them and in range, or else the nearest one that is. The browser only ever names
   * a preference, so a made-up id or a target behind you gets you exactly what no lock would.
   */
  private aimTarget(player: WorldPlayer, coneDegrees: number, range: number, needsClearLine: boolean): Creature | null {
    const { state, aimCreature } = player;
    const sin = Math.sin(state.yaw);
    const cos = Math.cos(state.yaw);
    const edge = Math.cos((coneDegrees * Math.PI) / 360);
    let best: Creature | null = null;
    let bestSquared = Infinity;
    for (const creature of this.field.creatures) {
      if (!creature.alive || this.field.untouchable(creature)) continue;
      const dx = creature.x - state.x;
      const dz = creature.z - state.z;
      const squared = dx * dx + dz * dz;
      const reach = range + creature.kind.radius;
      if (squared > reach * reach) continue;
      const locked = aimCreature !== 0 && creature.id === aimCreature;
      if (!locked && squared >= bestSquared) continue;
      if (squared > 0.01 && (dx * sin + dz * cos) / Math.sqrt(squared) < edge) continue;
      // Looked at last, because it's the expensive check.
      if (needsClearLine && segmentBlocked(state.x, state.z, creature.x, creature.z)) continue;
      if (locked) return creature;
      best = creature;
      bestSquared = squared;
    }
    return best;
  }

  private landMeteors(): void {
    for (let index = this.meteors.length - 1; index >= 0; index -= 1) {
      const meteor = this.meteors[index];
      if (meteor.landsAtTick > this.tickNumber) continue;
      this.meteors[index] = this.meteors[this.meteors.length - 1];
      this.meteors.pop();
      this.landMeteor(meteor);
    }
  }

  private landMeteor(meteor: Meteor): void {
    const { owner, shape } = meteor;
    // Before its hits, so the blast is already on screen when the creatures react to it.
    this.emit(
      {
        k: 'meteorEnd',
        id: meteor.id,
        by: owner.id,
        x: round2(meteor.x),
        z: round2(meteor.z),
        radius: shape.radius,
        style: meteor.styleIndex,
      },
      meteor.x,
      meteor.z,
      owner.id,
    );
    this.hitPvpArea(owner, meteor.battle, meteor.damage, meteor.x, meteor.z, shape.radius, shape.maxTargets);
    const targets = this.scratch;
    const distances = this.scratchDistance;
    targets.length = 0;
    distances.clear();
    for (const creature of this.field.creatures) {
      if (!creature.alive || this.field.untouchable(creature)) continue;
      const dx = creature.x - meteor.x;
      const dz = creature.z - meteor.z;
      const squared = dx * dx + dz * dz;
      const limit = shape.radius + creature.kind.radius;
      if (squared > limit * limit) continue;
      targets.push(creature);
      distances.set(creature, squared);
    }
    targets.sort((a, b) => distances.get(a)! - distances.get(b)!);
    let hits = 0;
    for (const creature of targets) {
      if (hits >= shape.maxTargets) break;
      // A wall still shelters whatever is behind it from the blast.
      if (segmentBlocked(meteor.x, meteor.z, creature.x, creature.z)) continue;
      this.hitCreature(creature, owner, meteor.damage, meteor.stagger, meteor.styleIndex);
      hits += 1;
    }
  }

  private moveProjectiles(): void {
    for (let index = this.projectiles.length - 1; index >= 0; index -= 1) {
      const shot = this.projectiles[index];
      if (this.moveProjectile(shot)) {
        this.projectiles[index] = this.projectiles[this.projectiles.length - 1];
        this.projectiles.pop();
      }
    }
  }

  /** Moves one projectile along this tick's segment. True when it has finished. */
  private moveProjectile(shot: Projectile): boolean {
    if (shot.crescent) return this.moveCrescent(shot, shot.crescent);
    if (shot.target) {
      if (shot.target.alive && !this.field.untouchable(shot.target)) {
        const toX = shot.target.x - shot.x;
        const toZ = shot.target.z - shot.z;
        steerToward(shot.dirX, shot.dirZ, toX, toZ, shot.turnPerTick, this.steered);
        shot.dirX = this.steered.x;
        shot.dirZ = this.steered.z;
      } else {
        shot.target = null;
      }
    }
    const travel = Math.min(shot.shape.speed * TICK_DT, shot.remaining);
    let reach = travel;
    let struck: Creature | null = null;
    for (const creature of this.field.creatures) {
      if (!creature.alive || this.field.untouchable(creature)) continue;
      const toX = creature.x - shot.x;
      const toZ = creature.z - shot.z;
      const along = Math.max(0, Math.min(reach, toX * shot.dirX + toZ * shot.dirZ));
      const offX = toX - shot.dirX * along;
      const offZ = toZ - shot.dirZ * along;
      const limit = creature.kind.radius + PROJECTILE_RADIUS;
      if (offX * offX + offZ * offZ <= limit * limit) {
        struck = creature;
        reach = along;
      }
    }
    let pvpStrike: WorldPlayer | undefined;
    for (const opponent of this.pvpTargets(shot.owner, shot.battle)) {
      if (isInvulnerable(opponent.state, opponent.derived)) continue;
      const toX = opponent.state.x - shot.x;
      const toZ = opponent.state.z - shot.z;
      const along = Math.max(0, Math.min(travel, toX * shot.dirX + toZ * shot.dirZ));
      const offX = toX - shot.dirX * along;
      const offZ = toZ - shot.dirZ * along;
      const limit = PLAYER_RADIUS + PROJECTILE_RADIUS;
      const x = shot.x + shot.dirX * along;
      const z = shot.z + shot.dirZ * along;
      if (along <= reach && offX * offX + offZ * offZ <= limit * limit &&
        !segmentBlocked(x, z, opponent.state.x, opponent.state.z) &&
        this.crossesMist(x, z, opponent.state.x, opponent.state.z) < 0) {
        pvpStrike = opponent;
        struck = null;
        reach = along;
      }
    }
    const endX = shot.x + shot.dirX * reach;
    const endZ = shot.z + shot.dirZ * reach;
    if (segmentBlocked(shot.x, shot.z, endX, endZ)) {
      this.stopAtWall(shot, reach);
      this.finishShot(shot, null, true);
      return true;
    }
    // The mist swallows anything shot through it while the boss lives (R14).
    const mist = this.crossesMist(shot.x, shot.z, endX, endZ);
    if (mist >= 0) {
      shot.x += shot.dirX * reach * mist;
      shot.z += shot.dirZ * reach * mist;
      this.finishShot(shot, null, false);
      return true;
    }
    shot.x = endX;
    shot.z = endZ;
    shot.remaining -= reach;
    if (struck || pvpStrike) {
      this.finishShot(shot, struck, true, pvpStrike);
      return true;
    }
    if (shot.remaining <= 1e-6) {
      this.finishShot(shot, null, false);
      return true;
    }
    return false;
  }

  /** A crescent sweeps a wide band instead of a line, and passes through what it cuts until it's spent. */
  private moveCrescent(shot: Projectile, shape: CrescentShape): boolean {
    const startX = shot.x;
    const startZ = shot.z;
    let travel = Math.min(shape.speed * TICK_DT, shot.remaining);
    // The mist swallows it while the boss lives (R14): it cuts what it reaches on this side, then ends.
    const mist = this.crossesMist(startX, startZ, startX + shot.dirX * travel, startZ + shot.dirZ * travel);
    if (mist >= 0) travel *= mist;
    const blocked = segmentBlocked(startX, startZ, startX + shot.dirX * travel, startZ + shot.dirZ * travel);
    if (blocked) {
      this.stopAtWall(shot, travel);
    } else {
      shot.x += shot.dirX * travel;
      shot.z += shot.dirZ * travel;
    }
    const reach = blocked ? Math.hypot(shot.x - startX, shot.z - startZ) : travel;
    shot.remaining -= travel;

    const targets = this.scratch;
    const distances = this.scratchDistance;
    targets.length = 0;
    distances.clear();
    for (const creature of this.field.creatures) {
      if (!creature.alive || shot.cut?.has(creature) || this.field.untouchable(creature)) continue;
      const toX = creature.x - startX;
      const toZ = creature.z - startZ;
      const { radius } = creature.kind;
      const along = toX * shot.dirX + toZ * shot.dirZ;
      if (along < -radius || along > reach + radius) continue;
      const sideways = Math.abs(toX * shot.dirZ - toZ * shot.dirX);
      if (sideways > shape.width / 2 + radius) continue;
      targets.push(creature);
      distances.set(creature, along);
    }
    targets.sort((a, b) => distances.get(a)! - distances.get(b)!);
    for (const creature of targets) {
      if (shot.hits >= shape.maxTargets) break;
      // Its tips can reach around a wall that the middle of it missed.
      const along = Math.max(0, distances.get(creature)!);
      if (segmentBlocked(startX + shot.dirX * along, startZ + shot.dirZ * along, creature.x, creature.z)) continue;
      shot.cut?.add(creature);
      shot.hits += 1;
      this.hitCreature(creature, shot.owner, shot.damage, shot.stagger, shot.styleIndex, shot.heavy, shot.full);
    }

    for (const opponent of this.pvpTargets(shot.owner, shot.battle)) {
      if ((shot.cutPlayers?.size ?? 0) >= shape.maxTargets) break;
      if (shot.cutPlayers?.has(opponent)) continue;
      if (this.hitOpponentInBand(opponent, shot.damage, startX, startZ, shot.dirX, shot.dirZ, reach, shape.width / 2)) {
        (shot.cutPlayers ??= new Set()).add(opponent);
      }
    }
    if (blocked || shot.hits >= shape.maxTargets) {
      this.finishShot(shot, null, true);
      return true;
    }
    if (mist >= 0) {
      this.finishShot(shot, null, false);
      return true;
    }
    if (shot.remaining <= 1e-6) {
      this.finishShot(shot, null, false);
      return true;
    }
    return false;
  }

  /** Puts the projectile at the last open spot before the wall, so its splash stays on this side. */
  private stopAtWall(shot: { x: number; z: number; dirX: number; dirZ: number }, reach: number): void {
    const stepSize = 0.25;
    let walked = 0;
    while (walked + stepSize < reach) {
      const nextX = shot.x + shot.dirX * stepSize;
      const nextZ = shot.z + shot.dirZ * stepSize;
      if (segmentBlocked(shot.x, shot.z, nextX, nextZ)) return;
      shot.x = nextX;
      shot.z = nextZ;
      walked += stepSize;
    }
  }

  private finishShot(shot: Projectile, struck: Creature | null, hit: boolean, pvpStrike?: WorldPlayer): void {
    const { owner, shape } = shot;
    if (pvpStrike) this.hitOpponent(pvpStrike, shot.damage, shot.x, shot.z);
    if (hit && shape.splash > 0) {
      this.hitPvpArea(owner, shot.battle, shot.damage, shot.x, shot.z, shape.splash, shape.maxTargets, pvpStrike);
    }
    let hits = 0;
    if (struck) {
      this.hitCreature(struck, owner, shot.damage, shot.stagger, shot.styleIndex, shot.heavy, shot.full);
      hits += 1;
    }
    if (hit && shape.splash > 0) {
      const targets = this.scratch;
      const distances = this.scratchDistance;
      targets.length = 0;
      distances.clear();
      for (const creature of this.field.creatures) {
        if (!creature.alive || creature === struck || this.field.untouchable(creature)) continue;
        const dx = creature.x - shot.x;
        const dz = creature.z - shot.z;
        const squared = dx * dx + dz * dz;
        const limit = shape.splash + creature.kind.radius;
        if (squared > limit * limit) continue;
        targets.push(creature);
        distances.set(creature, squared);
      }
      targets.sort((a, b) => distances.get(a)! - distances.get(b)!);
      for (const creature of targets) {
        if (hits >= shape.maxTargets) break;
        if (segmentBlocked(shot.x, shot.z, creature.x, creature.z)) continue;
        this.hitCreature(creature, owner, shot.damage, shot.stagger, shot.styleIndex, shot.heavy, shot.full);
        hits += 1;
      }
    }
    this.emit(
      {
        k: 'shotEnd',
        id: shot.id,
        x: round2(shot.x),
        z: round2(shot.z),
        hit: hit ? 1 : 0,
        splash: shape.splash,
        style: shot.styleIndex,
      },
      shot.x,
      shot.z,
      owner.id,
    );
  }

  /**
   * Launches one boss projectile with its form's numbers, damage already scaled for the fight. Skipped when
   * MAX_BOSS_SHOTS are already flying, so a crowd can't flood the arena (or the network) with them.
   */
  private launchBossShot(boss: Creature, x: number, z: number, yaw: number, form: BossShotFormId, target: WorldPlayer | null): void {
    if (this.bossShots.length >= MAX_BOSS_SHOTS) return;
    const scale = bossDamageScale(boss.boss?.fighters ?? 1);
    const fork = BOSS_MOVES.forkBomb;
    let speed: number = BOSS_MOVES.fireballs.speed;
    let range: number = BOSS_MOVES.fireballs.range;
    let radius: number = BOSS_MOVES.fireballs.radius;
    let damage: number = BOSS_MOVES.fireballs.damage;
    let move: BossMoveId = BossMove.Fireballs;
    let turn = 0;
    let forkAt = Infinity;
    if (form === BossShotForm.ForkOrb) {
      speed = fork.orbSpeed;
      range = fork.orbRange;
      radius = fork.orbRadius;
      damage = fork.damage;
      move = BossMove.ForkBomb;
      turn = target ? (fork.orbTurnDegreesPerSecond * Math.PI) / 180 : 0;
      forkAt = fork.forkAfterSeconds;
    } else if (form === BossShotForm.ForkShard) {
      speed = fork.shardSpeed;
      range = fork.shardRange;
      radius = fork.shardRadius;
      damage = fork.shardDamage;
      move = BossMove.ForkBomb;
    }
    // The same id counter as players' shots, so the browser never mixes two up.
    const id = this.nextProjectileId++;
    this.bossShots.push({
      id,
      boss,
      form,
      x,
      z,
      dirX: Math.sin(yaw),
      dirZ: Math.cos(yaw),
      speed,
      remaining: range,
      radius,
      damage: Math.round(damage * scale),
      move,
      target: turn > 0 ? target : null,
      turnPerTick: turn * TICK_DT,
      age: 0,
      forkAt,
    });
    const event: Extract<GameEvent, { k: 'bossShot' }> = {
      k: 'bossShot',
      id,
      c: boss.id,
      x: round2(x),
      z: round2(z),
      yaw: round2(yaw),
      speed,
      range,
      r: radius,
    };
    if (form !== BossShotForm.Fire) event.f = form;
    if (turn > 0 && target) {
      event.tg = target.id;
      event.tr = Math.round(turn * 1000) / 1000;
    }
    this.emit(event, x, z, 0);
  }

  /** Ends every projectile this boss has in the air, as fizzles, when its fight ends or it falls. */
  private clearBossShots(boss: Creature): void {
    for (let index = this.bossShots.length - 1; index >= 0; index -= 1) {
      const shot = this.bossShots[index];
      if (shot.boss !== boss) continue;
      this.endBossShot(shot, 0, 0);
      this.bossShots[index] = this.bossShots[this.bossShots.length - 1];
      this.bossShots.pop();
    }
  }

  private endBossShot(shot: BossShot, hit: 0 | 1, victim: number, fork = false): void {
    const event: Extract<GameEvent, { k: 'bossShotEnd' }> = {
      k: 'bossShotEnd',
      id: shot.id,
      x: round2(shot.x),
      z: round2(shot.z),
      hit,
      v: victim,
    };
    if (fork) event.fk = 1;
    this.emit(event, shot.x, shot.z, hit === 1 ? victim : 0);
  }

  private moveBossShots(): void {
    for (let index = this.bossShots.length - 1; index >= 0; index -= 1) {
      const shot = this.bossShots[index];
      const outcome = this.moveBossShot(shot);
      if (outcome === 0) continue;
      this.bossShots[index] = this.bossShots[this.bossShots.length - 1];
      this.bossShots.pop();
      // Its shards go on the end, which this backward loop has already passed: they first move next tick.
      if (outcome === 2) this.forkShot(shot);
    }
  }

  /**
   * One tick of a boss projectile. It burns the first fighter it touches; a roll's safe frames let it pass. A fork
   * orb homes on its fighter and splits in two after forkAfterSeconds. Walls and the arena's edge end them all.
   */
  private moveBossShot(shot: BossShot): 0 | 1 | 2 {
    shot.age += TICK_DT;
    if (shot.age >= shot.forkAt - 1e-6) return 2;
    if (shot.target) {
      if (this.arena.isFighter(shot.target)) {
        const { state } = shot.target;
        steerToward(shot.dirX, shot.dirZ, state.x - shot.x, state.z - shot.z, shot.turnPerTick, this.steered);
        shot.dirX = this.steered.x;
        shot.dirZ = this.steered.z;
      } else {
        // Its quarry died or left: it flies straight from here.
        shot.target = null;
      }
    }
    const travel = Math.min(shot.speed * TICK_DT, shot.remaining);
    const limit = shot.radius + PLAYER_RADIUS;
    let reach = travel;
    let struck: WorldPlayer | null = null;
    // Only fighters (R13): nobody outside the arena can be hit through the gate.
    for (const target of this.arena.fighters) {
      const player = target as WorldPlayer;
      const { state } = player;
      if (player.gone || state.deadTime > 0 || isInvulnerable(state, player.derived)) continue;
      const toX = state.x - shot.x;
      const toZ = state.z - shot.z;
      const along = Math.max(0, Math.min(travel, toX * shot.dirX + toZ * shot.dirZ));
      const offX = toX - shot.dirX * along;
      const offZ = toZ - shot.dirZ * along;
      if (offX * offX + offZ * offZ > limit * limit || along > reach) continue;
      struck = player;
      reach = along;
    }
    const endX = shot.x + shot.dirX * reach;
    const endZ = shot.z + shot.dirZ * reach;
    if (segmentBlocked(shot.x, shot.z, endX, endZ)) {
      this.stopAtWall(shot, reach);
      this.endBossShot(shot, 0, 0);
      return 1;
    }
    shot.x = endX;
    shot.z = endZ;
    shot.remaining -= reach;
    if (struck) {
      this.endBossShot(shot, 1, struck.id);
      // Knocked along the way it was flying.
      this.hurt(shot.boss, struck, shot.damage, shot.x - shot.dirX, shot.z - shot.dirZ, shot.move);
      return 1;
    }
    if (shot.remaining <= 1e-6 || !isInsideArena(shot.x, shot.z)) {
      this.endBossShot(shot, 0, 0);
      return 1;
    }
    return 0;
  }

  /** A fork orb splits: it ends (fk 1), and two fast shards fly on from where it was, either side of its heading. */
  private forkShot(shot: BossShot): void {
    this.endBossShot(shot, 0, 0, true);
    const heading = Math.atan2(shot.dirX, shot.dirZ);
    const spread = (BOSS_MOVES.forkBomb.forkSpreadDegrees * Math.PI) / 180;
    this.launchBossShot(shot.boss, shot.x, shot.z, heading - spread, BossShotForm.ForkShard, null);
    this.launchBossShot(shot.boss, shot.x, shot.z, heading + spread, BossShotForm.ForkShard, null);
  }

  /**
   * One player's blow on one creature. heavy is the HeavyId when a heavy attack dealt it (-1 otherwise) and full
   * says that heavy was fully charged: the 'hit' event carries them (hv, fc) only when set, so an ordinary hit's
   * event is exactly what it always was.
   */
  private hitCreature(
    creature: Creature,
    attacker: WorldPlayer,
    damage: number,
    power: number,
    styleIndex: number,
    heavy = -1,
    full = false,
  ): void {
    // Only someone in the fight can hurt the boss (R14), and nothing touches it in the sky.
    if (creature.boss && (!this.arena.isFighter(attacker) || this.field.untouchable(creature))) return;
    const healthBefore = creature.health;
    creature.health = Math.max(0, creature.health - damage);
    creature.hitters.set(attacker, this.time);
    // For the boss damage leaderboard. Only what it really lost counts, not overkill.
    if (creature.boss) this.hooks.credit(attacker, { bossDamage: Math.round(healthBefore - creature.health) });

    // A boss's stance fills from the same power. Breaking it, or already being down, takes the place of a stagger.
    const stunned = creature.boss?.stunned ?? false;
    const stanceBroke = creature.health > 0 && this.field.addStance(creature, power);

    if (this.time - creature.lastPoiseHit > POISE_RESET_SECONDS) creature.poise = 0;
    creature.lastPoiseHit = this.time;
    creature.poise += power;
    const poiseBroke =
      !stunned && !stanceBroke && creature.health > 0 && creature.poise >= creature.poiseMax && this.field.poiseCanBreak(creature);
    if (poiseBroke || stanceBroke) creature.poise = 0;

    const killed = creature.health <= 0;
    const event: Extract<GameEvent, { k: 'hit' }> = {
      k: 'hit',
      by: attacker.id,
      c: creature.id,
      x: round2(creature.x),
      z: round2(creature.z),
      dmg: damage,
      style: styleIndex,
      kill: killed ? 1 : 0,
      stagger: poiseBroke ? 1 : 0,
    };
    if (heavy >= 0) {
      event.hv = heavy;
      if (full) event.fc = 1;
    }
    this.emit(event, creature.x, creature.z, attacker.id);
    if (killed) {
      this.field.onDeath(creature);
      this.reward(creature);
    } else if (stanceBroke) {
      this.field.breakStance(creature);
    } else {
      this.field.onHit(creature, attacker, poiseBroke);
    }
  }

  /**
   * Loot is personal: everyone who helped recently gets a full roll of their own. For the boss that is everyone
   * in the fight plus everyone who hit it in the last minute, each once (R7), and its grace lights for them.
   */
  private reward(creature: Creature): void {
    const { kind } = creature;
    const isBoss = creature.boss !== null;
    const window = isBoss ? BOSS_LOOT_WINDOW_SECONDS : LOOT_WINDOW_SECONDS;
    const earners: WorldPlayer[] = [];
    if (isBoss) {
      for (const target of this.arena.fighters) {
        if (this.arena.isFighter(target)) earners.push(target as WorldPlayer);
      }
    }
    for (const [target, hitAt] of creature.hitters) {
      const player = target as WorldPlayer;
      if (player.gone || this.time - hitAt > window || earners.includes(player)) continue;
      earners.push(player);
    }
    for (const player of earners) {
      // Wolves, bulls and bosses count as enemies, the rest as animals. The leaderboard adds the two together.
      const isEnemy = isHostile(kind);
      if (isEnemy) player.enemies += 1;
      else player.animals += 1;
      let dust = 0;
      if (this.random() < kind.dustChance) {
        dust = kind.dustMin + Math.floor(this.random() * (kind.dustMax - kind.dustMin + 1));
        player.dust += dust;
        this.emit(
          { k: 'dust', x: round2(creature.x), z: round2(creature.z), n: dust, to: player.id },
          creature.x,
          creature.z,
          player.id,
        );
      }
      this.hooks.credit(
        player,
        isBoss
          ? { dust, enemies: 1, animals: 0, bossKills: 1 }
          : { dust, enemies: isEnemy ? 1 : 0, animals: isEnemy ? 0 : 1 },
      );
      player.selfChanged = true;
      if (player.enemies >= FIRST_BLOOD_KILLS) this.grant(player, 'first_blood');
      if (player.animals >= BEAST_HUNTER_KILLS) this.grant(player, 'beast_hunter');
      if (isBoss) {
        this.grant(player, BOSS_ACHIEVEMENT);
        if (this.bossGrace && !player.graces.has(this.bossGrace.id)) this.discover(player, this.bossGrace);
      }
    }
    creature.hitters.clear();
  }

  private grant(player: WorldPlayer, achievement: string): void {
    if (player.achievements.has(achievement)) return;
    player.achievements.add(achievement);
    this.hooks.unlock(player, achievement).then(
      (isNew) => {
        if (isNew && !player.gone) this.hooks.send(player, { t: 'unlock', achievement });
      },
      // The next kill tries again.
      () => player.achievements.delete(achievement),
    );
  }

  /* Duels. Both seats point to one server-owned challenge, which also identifies delayed attacks. */

  private duelPeer(duel: Duel, player: WorldPlayer): WorldPlayer {
    return player === duel.challenger ? duel.recipient : duel.challenger;
  }

  private reportDuel(duel: Duel, player: WorldPlayer, phase: DuelStatus['phase']): void {
    if (!player.gone) {
      this.hooks.send(player, { t: 'duel', id: duel.id, opponent: this.duelPeer(duel, player).info.username, phase });
    }
  }

  private endDuel(duel: Duel, phase: DuelStatus['phase'], loser?: WorldPlayer): void {
    for (const player of [duel.challenger, duel.recipient]) {
      this.duels.delete(player);
      this.reportDuel(duel, player, loser ? (loser === player ? 'lost' : 'won') : phase);
    }
  }

  private pvpEligible(player: WorldPlayer): boolean {
    const { state } = player;
    return !player.gone && state.deadTime <= 0 && state.health > 0 && state.resting === 0 &&
      state.fogTime <= 0 && !this.arena.isFighter(player);
  }

  private canChallenge(a: WorldPlayer, b: WorldPlayer): boolean {
    return a !== b && !this.parties.sameParty(a, b) && !this.parties.busy(a) && !this.parties.busy(b) &&
      this.pvpEligible(a) && this.pvpEligible(b);
  }

  private handleDuelAction(player: WorldPlayer, action: DuelAction): void {
    const duel = this.duels.get(player);
    if (action.t === 'challenge') {
      const recipient = this.players.find((other) => other.id === action.player);
      if (!recipient || duel || this.duels.has(recipient) || !this.canChallenge(player, recipient)) {
        this.refuse(player, 'duel_unavailable');
        return;
      }
      const challenge: Duel = {
        id: this.nextDuelId++, challenger: player, recipient, expires: this.time + DUEL_CHALLENGE_SECONDS, active: false,
      };
      this.duels.set(player, challenge);
      this.duels.set(recipient, challenge);
      this.reportDuel(challenge, player, 'outgoing');
      this.reportDuel(challenge, recipient, 'incoming');
      return;
    }
    if (!duel || duel.id !== action.id) return;
    if (action.t === 'duelCancel') {
      this.endDuel(duel, 'cancelled', duel.active ? player : undefined);
      return;
    }
    if (duel.active || duel.recipient !== player) return;
    if (!action.accept) {
      this.endDuel(duel, 'declined');
      return;
    }
    if (!this.canChallenge(duel.challenger, player) || this.isBusy(duel.challenger) || this.isBusy(player)) {
      this.refuse(player, 'duel_unavailable');
      return;
    }
    duel.active = true;
    this.reportDuel(duel, duel.challenger, 'active');
    this.reportDuel(duel, player, 'active');
  }

  private activeDuel(player: WorldPlayer): Duel | undefined {
    const duel = this.duels.get(player);
    return duel?.active ? duel : undefined;
  }

  private attackBattle(player: WorldPlayer): PvpBattle | undefined {
    const duel = this.activeDuel(player);
    if (duel || player.partyAttackId === undefined) return duel;
    const battle = this.parties.combatFor(player);
    return battle?.id === player.partyAttackId ? battle : undefined;
  }

  /** Use the battle from windup or launch, and only hit living opponents still in that same battle. */
  private pvpTargets(owner: WorldPlayer, battle: PvpBattle | undefined): readonly WorldPlayer[] {
    if (!battle || !this.pvpEligible(owner)) return NO_PVP_TARGETS;
    const partyBattle = 'teams' in battle;
    const targets = partyBattle ? this.parties.opponents(owner, battle)
      : this.activeDuel(owner) === battle ? [this.duelPeer(battle, owner)] : NO_PVP_TARGETS;
    if (!targets.length) return NO_PVP_TARGETS;
    return targets.filter((target) => {
      const current = partyBattle ? this.parties.combatFor(target) : this.activeDuel(target);
      return current === battle && !this.parties.sameParty(owner, target) && this.pvpEligible(target) &&
        this.crossesMist(owner.state.x, owner.state.z, target.state.x, target.state.z) < 0;
    });
  }

  private hitOpponent(
    target: WorldPlayer, damage: number, x: number, z: number,
  ): boolean {
    const { state } = target;
    if (segmentBlocked(x, z, state.x, state.z) || this.crossesMist(x, z, state.x, state.z) >= 0) return false;
    const yaw = Math.atan2(state.x - x, state.z - z);
    return this.damagePlayer(target, damage, x, z, yaw, {
      k: 'duelHit', v: target.id, x: round2(state.x), z: round2(state.z), yaw: round2(yaw), dmg: damage,
    });
  }

  private hitOpponentInBand(
    target: WorldPlayer, damage: number, x: number, z: number, dirX: number, dirZ: number, reach: number, halfWidth: number,
  ): boolean {
    const dx = target.state.x - x;
    const dz = target.state.z - z;
    const along = dx * dirX + dz * dirZ;
    if (along < -PLAYER_RADIUS || along > reach + PLAYER_RADIUS ||
      Math.abs(dx * dirZ - dz * dirX) > halfWidth + PLAYER_RADIUS) return false;
    const nearest = Math.max(0, Math.min(along, reach));
    return this.hitOpponent(target, damage, x + nearest * dirX, z + nearest * dirZ);
  }

  private hitPvpArea(
    owner: WorldPlayer, battle: PvpBattle | undefined, damage: number, x: number, z: number, radius: number,
    max: number, alreadyHit?: WorldPlayer,
  ): void {
    let hits = alreadyHit ? 1 : 0;
    for (const target of this.pvpTargets(owner, battle)) {
      if (hits >= max) break;
      if (target === alreadyHit || Math.hypot(target.state.x - x, target.state.z - z) > radius + PLAYER_RADIUS) continue;
      if (this.hitOpponent(target, damage, x, z)) hits += 1;
    }
  }

  /* Binary Graces. */

  /**
   * Takes a player's word for nothing: every action below reads only the server's own state. Each player has a
   * small token bucket, so a flood of messages is dropped here before it can cost anything (SPEC2.md 11b).
   */
  handleAction(player: WorldPlayer, action: PlayerAction): void {
    if (!this.takeActionToken(player, action.t === 'aim' ? AIM_ACTION_COST : 1)) return;
    if (action.t === 'party') {
      this.parties.handle(player, action);
      return;
    }
    if (action.t === 'challenge' || action.t === 'duelReply' || action.t === 'duelCancel') {
      this.handleDuelAction(player, action);
      return;
    }
    if (action.t === 'aim') {
      player.aimCreature = action.c;
      return;
    }
    if (player.state.deadTime > 0) return;
    if (action.t === 'stand') player.state.resting = 0;
    else if (action.t === 'upgrade') this.tryUpgrade(player, action.stat);
    else this.tryTravel(player, action.grace);
  }

  /** Refills ACTION_TOKENS a second of world time, up to ACTION_TOKENS, and spends cost. False when there's not enough. */
  private takeActionToken(player: WorldPlayer, cost: number): boolean {
    const elapsed = this.time - player.actionTokensAt;
    if (elapsed > 0) player.actionTokens = Math.min(ACTION_TOKENS, player.actionTokens + elapsed * ACTION_TOKENS);
    player.actionTokensAt = this.time;
    if (player.actionTokens < cost - 1e-9) return false;
    player.actionTokens -= cost;
    return true;
  }

  private refuse(player: WorldPlayer, reason: RefusalReason): void {
    this.hooks.send(player, { t: 'refused', reason });
  }

  /** 'too_soon', at most once a second, so holding a button down doesn't turn into a stream of messages. */
  private refuseTooSoon(player: WorldPlayer): void {
    if (this.time < player.noticeAt) return;
    player.noticeAt = this.time + NOTICE_SECONDS;
    this.refuse(player, 'too_soon');
  }

  private discoverNearby(player: WorldPlayer): void {
    const { state } = player;
    if (state.deadTime > 0) return;
    const bossUp = this.arena.bossAlive;
    for (const grace of this.config.graces) {
      if (player.graces.has(grace.id)) continue;
      // The boss's grace is lit by beating it, or by walking up to it while it's down (R12).
      if (bossUp && isBossGrace(grace)) continue;
      const dx = grace.x - state.x;
      const dz = grace.z - state.z;
      if (dx * dx + dz * dz <= GRACE_DISCOVER_RADIUS * GRACE_DISCOVER_RADIUS) this.discover(player, grace);
    }
  }

  private discover(player: WorldPlayer, grace: MapGrace): void {
    // Marked before the database answers, so it's only asked once.
    player.graces.add(grace.id);
    this.hooks.send(player, { t: 'grace', id: grace.id });
    this.grant(player, 'first_grace');
    // If this didn't save, it can be lit again on the next visit, because the next login won't list it.
    void this.hooks.discoverGrace(player, grace).catch(() => undefined);
  }

  private tryRest(player: WorldPlayer): void {
    const { state } = player;
    if (state.resting > 0 || this.isBusy(player)) return;
    const grace = this.graceInReach(state);
    if (!grace) return;
    if (this.activeDuel(player)) {
      this.refuse(player, 'duel_in_progress');
      return;
    }
    if (this.parties.committed(player)) {
      this.refuse(player, 'party_battle_in_progress');
      return;
    }
    // Sitting down writes a save, so rest, stand, rest can't be repeated faster than this.
    if (this.time < player.restReadyAt) {
      this.refuseTooSoon(player);
      return;
    }
    // Nobody rests in the arena while the boss lives (R12).
    if ((isBossGrace(grace) && this.arena.bossAlive) || this.field.huntersNear(state.x, state.z, REST_DANGER_RADIUS)) {
      this.refuse(player, 'enemies_near');
      return;
    }
    if (!player.graces.has(grace.id)) this.discover(player, grace);
    const seat = this.freeSeat(grace, player);
    if (seat === null) {
      this.refuse(player, 'grace_full');
      return;
    }
    this.sitAt(player, grace, seat);
  }

  private graceInReach(state: SimState): MapGrace | null {
    for (const grace of this.config.graces) {
      const dx = grace.x - state.x;
      const dz = grace.z - state.z;
      if (dx * dx + dz * dz <= GRACE_REST_RANGE * GRACE_REST_RANGE) return grace;
    }
    return null;
  }

  /** The open seat nearest the player, so they sit down where they already are. Null when all are taken. */
  private freeSeat(grace: MapGrace, player: WorldPlayer): number | null {
    const taken = new Set<number>();
    for (const other of this.players) {
      if (other !== player && other.state.resting === grace.id) taken.add(other.seat);
    }
    const { state } = player;
    let best: number | null = null;
    let bestDistance = Infinity;
    for (let seat = 0; seat < GRACE_SEATS; seat += 1) {
      if (taken.has(seat)) continue;
      const spot = graceSeat(grace, seat);
      const squared = (spot.x - state.x) ** 2 + (spot.z - state.z) ** 2;
      if (squared < bestDistance) {
        bestDistance = squared;
        best = seat;
      }
    }
    return best;
  }

  /** Puts the player on the seat, refills everything and makes this grace their way back. */
  private sitAt(player: WorldPlayer, grace: MapGrace, seat: number): void {
    const { state, derived } = player;
    const spot = graceSeat(grace, seat);
    state.x = spot.x;
    state.z = spot.z;
    state.yaw = spot.yaw;
    collide(state, PLAYER_RADIUS);
    state.moving = 0;
    state.resting = grace.id;
    player.seat = seat;
    state.health = derived.maxHealth;
    state.stamina = derived.maxStamina;
    state.magic = derived.maxMagic;
    state.potions = Math.max(state.potions, STARTING_POTIONS);
    state.regenDelay = 0;
    player.restReadyAt = this.time + REST_COOLDOWN_SECONDS;
    // Only a real change is written: sitting at the same grace again costs the database nothing.
    if (player.respawnGrace === grace.id) return;
    player.respawnGrace = grace.id;
    // Coming back here is a comfort, not a promise: losing this write only means the old spot next login.
    void this.hooks.saveRespawn(player, grace).catch(() => undefined);
  }

  private interruptRest(player: WorldPlayer): void {
    player.state.resting = 0;
    this.refuse(player, 'interrupted');
  }

  /** The ward keeps hunters from reaching a grace, so one getting this close is what ends a rest, and not a free kill. */
  private checkRestDanger(player: WorldPlayer): void {
    const { state } = player;
    if (state.resting > 0 && this.field.huntersNear(state.x, state.z, REST_DANGER_RADIUS)) this.interruptRest(player);
  }

  /** Resting is what the menu needs, and resting always means being at that grace, but this is checked again regardless. */
  private restingGrace(player: WorldPlayer): MapGrace | null {
    const { state } = player;
    if (state.resting <= 0) {
      this.refuse(player, 'not_resting');
      return null;
    }
    const grace = findGrace(this.config.graces, state.resting);
    if (!grace || Math.hypot(grace.x - state.x, grace.z - state.z) > GRACE_REST_RANGE) {
      this.refuse(player, 'too_far');
      return null;
    }
    return grace;
  }

  private tryUpgrade(player: WorldPlayer, stat: StatKey): void {
    if (player.upgrading || !this.restingGrace(player)) return;
    const { info } = player;
    if (info.stats[stat] >= MAX_STAT) {
      this.refuse(player, 'stat_maxed');
      return;
    }
    const cost = upgradeCost(info.level);
    if (player.dust < cost) {
      this.refuse(player, 'no_dust');
      return;
    }
    player.upgrading = true;
    this.hooks.upgradeStat(player, stat, cost).then(
      (done) => {
        player.upgrading = false;
        if (player.gone) return;
        if (done) this.applyUpgrade(player, stat, cost);
        else this.refuse(player, 'try_again');
      },
      () => {
        // Nothing was saved, so nothing was spent.
        player.upgrading = false;
        if (!player.gone) this.refuse(player, 'try_again');
      },
    );
  }

  /** Only after the database agreed: memory follows the save, never the other way around. */
  private applyUpgrade(player: WorldPlayer, stat: StatKey, cost: number): void {
    const { state, weapon } = player;
    player.dust -= cost;
    const stats = { ...player.info.stats, [stat]: player.info.stats[stat] + 1 };
    player.info = { ...player.info, stats, level: player.info.level + 1 };
    player.derived = deriveStats(stats, weapon);
    player.damage = attackDamage(weapon, stats);
    player.stagger = staggerPower(weapon, stats);
    // Resting already means full, and a raised maximum should still look full.
    if (state.resting > 0) {
      state.health = player.derived.maxHealth;
      state.stamina = player.derived.maxStamina;
      state.magic = player.derived.maxMagic;
    }
    player.selfChanged = true;
    this.grant(player, 'first_upgrade');
    // Everyone needs it: nameplates show the level, and Speed changes how long this player's swing lasts.
    for (const other of this.players) this.hooks.send(other, { t: 'info', player: player.info });
    this.hooks.send(player, { t: 'upgraded', stat });
  }

  /**
   * Travel from the map, from anywhere (SPEC2.md 7.3). Never during a boss fight, never mid-action, at most once
   * every TRAVEL_COOLDOWN_SECONDS, and only to a grace this save has lit. Everything is the server's own state.
   */
  private tryTravel(player: WorldPlayer, id: number): void {
    const { state } = player;
    if (this.activeDuel(player)) {
      this.refuse(player, 'duel_in_progress');
      return;
    }
    if (this.parties.committed(player)) {
      this.refuse(player, 'party_battle_in_progress');
      return;
    }
    if (this.arena.isFighter(player)) {
      this.refuse(player, 'in_fight');
      return;
    }
    if (travelBlock(state) === 'busy') {
      this.refuse(player, 'busy');
      return;
    }
    if (this.time < player.travelReadyAt) {
      this.refuseTooSoon(player);
      return;
    }
    const grace = findGrace(this.config.graces, id);
    if (!grace || !player.graces.has(grace.id)) {
      this.refuse(player, 'not_discovered');
      return;
    }
    if (state.resting === grace.id) return;
    player.travelReadyAt = this.time + TRAVEL_COOLDOWN_SECONDS;
    // Not a fighter (checked above), so the boss's grace while it lives puts them into the fight just inside the gate.
    if (isBossGrace(grace) && this.arena.bossAlive) {
      this.travelIntoFight(player);
      return;
    }
    // Hunters nearby would make the seat a trap, so it's the same check as sitting down.
    if (this.field.huntersNear(grace.x, grace.z, REST_DANGER_RADIUS)) {
      this.refuse(player, 'enemies_near');
      return;
    }
    const seat = this.freeSeat(grace, player);
    if (seat === null) {
      this.refuse(player, 'grace_full');
      return;
    }
    // Stood up from wherever they were, and nothing they had going comes along.
    state.resting = 0;
    this.clearActions(state);
    this.sitAt(player, grace, seat);
    this.emit({ k: 'respawn', v: player.id }, state.x, state.z, player.id);
  }

  /** Nothing under way survives a travel. travelBlock already refused anyone busy; this keeps snapshots clean. */
  private clearActions(state: SimState): void {
    state.attackTime = 0;
    state.heavy = HEAVY_NONE;
    state.charge = 0;
    state.pullTime = 0;
    state.staggerTime = 0;
    state.knockX = 0;
    state.knockZ = 0;
    state.moving = 0;
  }

  /**
   * Travel to the boss's grace while the boss lives (R11): no seat, but just inside the gate, standing and refilled
   * as if they had rested, and in the fight from the next tick. Where they come back after dying doesn't change.
   */
  private travelIntoFight(player: WorldPlayer): void {
    const { state, derived } = player;
    const spot = arenaArrival(this.random(), this.gateSpot);
    state.x = spot.x;
    state.z = spot.z;
    state.yaw = spot.yaw;
    collide(state, PLAYER_RADIUS);
    state.resting = 0;
    state.moving = 0;
    state.health = derived.maxHealth;
    state.stamina = derived.maxStamina;
    state.magic = derived.maxMagic;
    state.potions = Math.max(state.potions, STARTING_POTIONS);
    state.regenDelay = 0;
    this.clearActions(state);
    // The mist is up, and they are on its inside, so the sim knows before the next arena pass.
    state.arena |= ARENA_FOG;
    this.emit({ k: 'respawn', v: player.id }, state.x, state.z, player.id);
  }

  /* Chests. */

  /** True if there was a closed chest in reach, which is then being opened. */
  private tryOpenChest(player: WorldPlayer): boolean {
    if (this.time < player.chestRetryAt) return false;
    const { state } = player;
    for (const chest of this.config.chests) {
      if (player.chests.has(chest.id)) continue;
      const dx = chest.x - state.x;
      const dz = chest.z - state.z;
      if (dx * dx + dz * dz > INTERACT_RANGE * INTERACT_RANGE) continue;
      // Marked before the database answers, so holding the button can't ask twice.
      player.chests.add(chest.id);
      this.hooks.openChest(player, chest).then(
        (opened) => {
          if (!opened || player.gone) return;
          const potion = state.potions < MAX_POTIONS ? 1 : 0;
          state.potions += potion;
          player.dust += chest.dust;
          player.selfChanged = true;
          this.hooks.send(player, { t: 'chest', id: chest.id, dust: chest.dust, potion });
        },
        () => {
          // Nothing was saved, so nothing was given. It can be tried again shortly.
          player.chests.delete(chest.id);
          player.chestRetryAt = this.time + CHEST_RETRY_SECONDS;
        },
      );
      return true;
    }
    return false;
  }

  /* Snapshots. */

  private emit(event: GameEvent, x: number, z: number, about: number): void {
    this.eventCount += 1;
    this.events.push({ text: JSON.stringify(event), x, z, about, order: this.eventCount, tick: this.tickNumber });
  }

  /** A separate observer gets only this tick's events, without consuming client event cursors. */
  replayEvents(): GameEvent[] {
    return this.events.filter((event) => event.tick === this.tickNumber).map((event) => JSON.parse(event.text) as GameEvent);
  }

  /** Call before a round of snapshotFor: what's the same for everyone is built only once. */
  beginSnapshots(): void {
    this.snapshotStamp += 1;
    const list = this.players.map((player) => packSnapshot(player.id, player.state));
    this.snapshotList = JSON.stringify(list);
    this.bossBar = '';
    this.bossTimer = '';
    const boss = this.arena.boss;
    if (boss?.boss) {
      if (boss.alive) {
        const { stance, stanceMax, stunned, phase, cratered, craterX, craterZ } = boss.boss;
        const stunLeft = packStunLeft(stunned ? boss.timer : 0);
        // Where the awakening crashed down (indexes 8 and 9), so someone joining later still sees the crater.
        const crater = cratered ? `,${round2(craterX)},${round2(craterZ)}` : '';
        // R16: only fighters get it, so it's built once here and added per player below.
        this.bossBar =
          `,"b":[${boss.id},${boss.kindIndex},${Math.ceil(boss.health)},${Math.ceil(boss.maxHealth)},` +
          `${packStance(stance, stanceMax)},${stunLeft},${this.arena.count},${phase}${crater}]`;
      } else {
        // R8: how long until it comes back, for anyone near its arena.
        this.bossTimer = `,"r":${this.arena.secondsUntilBack()}`;
        this.bossTimerX = boss.camp.x;
        this.bossTimerZ = boss.camp.z;
      }
    }
  }

  /**
   * Call after a round of snapshotFor. Players take turns between ticks, so this tick's events stay
   * for the ones whose snapshot goes out next tick. Anything older has reached everyone by now.
   */
  endSnapshots(): void {
    const { events, tickNumber } = this;
    let kept = 0;
    for (const event of events) {
      if (event.tick === tickNumber) events[kept++] = event;
    }
    events.length = kept;
  }

  snapshotFor(player: WorldPlayer): string {
    const { state } = player;
    let text = `{"t":"s","a":${player.lastSeq},"p":${this.snapshotList},"c":[${this.nearbyCreatures(state)}]`;
    const events = this.eventsFor(player);
    if (events.length > 0) text += `,"e":[${events.join(',')}]`;
    if (this.bossBar !== '' && this.arena.isFighter(player)) text += this.bossBar;
    if (this.bossTimer !== '') {
      const dx = state.x - this.bossTimerX;
      const dz = state.z - this.bossTimerZ;
      const range = BOSS_FIGHT.timerRange;
      if (dx * dx + dz * dz <= range * range) text += this.bossTimer;
    }
    return `${text}}`;
  }

  private packCreature(c: Creature): string {
    if (c.packedAt !== this.snapshotStamp) {
      c.packedAt = this.snapshotStamp;
      // The health bar shows at least 1% for anything that's still alive.
      const percent = c.alive ? Math.max(1, Math.min(100, Math.ceil((c.health / c.maxHealth) * 100))) : 0;
      c.packed = `[${c.id},${c.kindIndex},${round2(c.x)},${round2(c.z)},${round2(c.yaw)},${c.visual},${percent}]`;
    }
    return c.packed;
  }

  private nearbyCreatures(state: SimState): string {
    // This runs for every player in every snapshot, so it keeps a short sorted list as it goes
    // instead of sorting everything in view, and reuses the same two arrays.
    const near = this.nearCreatures;
    const distances = this.nearDistances;
    let count = 0;
    const limit = CREATURE_VIEW_RADIUS * CREATURE_VIEW_RADIUS;
    for (const c of this.field.creatures) {
      if (c.mode === Mode.Gone) continue;
      const dx = c.x - state.x;
      const dz = c.z - state.z;
      const d = dx * dx + dz * dz;
      if (d > limit) continue;
      if (count === CREATURES_PER_SNAPSHOT) {
        if (d >= distances[count - 1]) continue;
        count -= 1;
      }
      let spot = count;
      while (spot > 0 && distances[spot - 1] > d) {
        near[spot] = near[spot - 1];
        distances[spot] = distances[spot - 1];
        spot -= 1;
      }
      near[spot] = c;
      distances[spot] = d;
      count += 1;
    }
    let text = '';
    for (let index = 0; index < count; index += 1) {
      text += index === 0 ? this.packCreature(near[index]) : `,${this.packCreature(near[index])}`;
    }
    return text;
  }

  private eventsFor(player: WorldPlayer): string[] {
    const chosen: string[] = [];
    const seen = player.eventsSeen;
    player.eventsSeen = this.eventCount;
    // Your own come first, so a crowd's effects can't push out what happened to you.
    for (const event of this.events) {
      if (event.order <= seen || event.about !== player.id) continue;
      if (chosen.length >= EVENTS_PER_SNAPSHOT) return chosen;
      chosen.push(event.text);
    }
    const limit = EVENT_VIEW_RADIUS * EVENT_VIEW_RADIUS;
    for (const event of this.events) {
      if (event.order <= seen || event.about === player.id) continue;
      const dx = event.x - player.state.x;
      const dz = event.z - player.state.z;
      if (dx * dx + dz * dz > limit) continue;
      if (chosen.length >= EVENTS_PER_SNAPSHOT) return chosen;
      chosen.push(event.text);
    }
    return chosen;
  }
}
