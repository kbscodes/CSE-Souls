/**
 * Animals and what they decide to do. Decisions run 10 times a second, in three groups so they
 * spread across ticks, and movement runs every tick. A creature with no player anywhere near is
 * asleep and costs almost nothing. docs/GAME_PLAN.md section 3 has the states this follows.
 *
 * The boss, Hartlof The Bull, runs its own loop every tick (runBoss). It only ever fights the players in its arena's
 * fight, the fighters, which BossArena (arena.ts) works out each tick and hands over through the host. BossArena
 * also starts and ends fights (startFight, endFight) and rescales it for the number of fighters (setFighters).
 */
import {
  BOSS_FIGHT,
  BOSS_MOVE_NAMES,
  BOSS_MOVES,
  BOSS_STANCE,
  bossCooldownScale,
  bossDamageScale,
  bossMaxHealth,
  bossPoiseScale,
  bossRecoverScale,
  BossMove,
  BossShotForm,
  bossStanceMax,
  fireballCount,
  forkOrbCount,
  moveUsable,
  rainMarkCount,
  rescaleHealth,
  type BossMoveId,
  type BossShotFormId,
} from '../../../shared/boss.js';
import { isBossGrace } from '../../../shared/arena.js';
import { CRITICAL_SECONDS } from '../../../shared/combat.js';
import { collide, segmentBlocked } from '../../../shared/collision.js';
import type { MapCamp, MapGrace } from '../../../shared/mapTypes.js';
import {
  CORPSE_SECONDS,
  CREATURE_BY_ID,
  CreatureState,
  isHostile,
  MAX_ATTACKERS_PER_PLAYER,
  type CreatureKind,
  type CreatureStateId,
} from '../../../shared/creatures.js';
import type { GameEvent } from '../../../shared/protocol.js';
import { isInvulnerable, jumpHeight, PLAYER_RADIUS, TICK_DT, TICK_RATE, type Derived, type SimState } from '../../../shared/sim.js';

export const Mode = {
  Sleep: 0,
  Idle: 1,
  Alert: 2,
  Chase: 3,
  Circle: 4,
  Windup: 5,
  Strike: 6,
  Recover: 7,
  Stagger: 8,
  Return: 9,
  Flee: 10,
  Dead: 11,
  Gone: 12,
} as const;
export type ModeId = (typeof Mode)[keyof typeof Mode];

const SLEEP_RADIUS = 60;
// A little wider than the wake distance, so a player at the edge doesn't flip it back and forth.
const STAY_AWAKE_RADIUS = 66;
const SLEEP_CHECK_TICKS = TICK_RATE / 2;
const ALERT_SECONDS = 0.4;
const STAGGER_CREATURE_SECONDS = 0.8;
// Long enough to be seen in a snapshot, which go out every other tick.
const STRIKE_SECONDS = 0.1;
const STRIKE_LUNGE_SPEED = 7;
const FACING_LOCK_SECONDS = 0.25;
const FLEE_SECONDS = 4;
/** Prey only notices a walking or standing player at this share of its usual distance. */
const QUIET_SHARE = 0.45;
const RETURN_HEAL_PER_SECOND = 0.2;
const CIRCLE_RADIUS = 4;
const PACK_RADIUS = 25;
/** A wolf pack sends one attacker at a time. */
const PACK_ATTACK_GAP_SECONDS = 1.2;
const TOKEN_SECONDS = 2.5;
/** No more than this much in a bite's range past the bite itself, for network delay. */
const BITE_TOLERANCE = 0.3;
const BITE_FACING_COS = 0.5;
const SEPARATION_NEIGHBORS = 4;
const SEPARATION_SPEED = 2;
const WANDER_PAUSE_MIN = 2;
const WANDER_PAUSE_MAX = 6;
const STUCK_CHECK_SECONDS = 1;
const STUCK_MIN_PROGRESS = 0.5;
const STUCK_LIMIT = 3;
/** Enemies keep out of this circle around a Binary Grace. */
const GRACE_WARD = 10;
// shared/collision.ts only promises to find colliders for circles up to this wide.
const LARGEST_COLLISION_RADIUS = 1;

/* The boss. Its moves and their numbers are in shared/boss.ts, so the browser's warnings match. */
const BOSS_MOVE_COUNT = BOSS_MOVE_NAMES.length;
/** The moves by wire id, so a move can be looked up without building a name each time. */
const BOSS_MOVE_LIST = BOSS_MOVE_NAMES.map((name) => BOSS_MOVES[name]);
/** Slow on purpose: walking around it is how a player gets behind it. */
const BOSS_TURN_RATE = 3;
/** How fast it turns to follow its target during a windup. */
const BOSS_TRACK_DEGREES_PER_SECOND = 150;
/** It stops turning this long before the hit, so a late sidestep works and the warning has settled. */
const BOSS_COMMIT_SECONDS = 0.35;
/** Beyond this it runs to close the gap instead of walking. */
const BOSS_RUN_DISTANCE = 12;
/** It stops walking in once the target is this deep in its swipe's reach. */
const BOSS_CLOSE_SHARE = 0.7;
/** A jump clears the leap's landing and the stomp's ring once the player is this high, in meters. */
const JUMP_CLEAR_HEIGHT = 0.3;
// Floating-point timers can end a hair above zero, which would put a hit one tick late.
const TIMER_EPSILON = 1e-6;
/** After a stun ends with no critical, it stands still this long before acting. */
const BOSS_RISE_SECONDS = 1;
/** A poise stagger, only between moves, lasts this long. */
const BOSS_STAGGER_SECONDS = 1.2;
/** Most Binary Rain glyphs alive at once. */
export const MAX_BOSS_MARKS = 40;
/** Extra Binary Rain glyphs land within this of the arena's centre, and this far apart where they can. */
const RAIN_SPREAD_RADIUS = 30;
const RAIN_SPACING = 4;
const RAIN_TRIES = 6;
/** Stack Overflow re-aims at its target this often while it's in the sky. */
const DIVE_AIM_SECONDS = 0.25;
/** A Stack Overflow looks for a target at least this far away first, so it crosses the arena. */
const DIVE_FAR_TARGET = 10;
/** Fork Bomb orbs leave fanned this far apart. */
const FORK_FAN_DEGREES = 25;
/** An empty fight puts it straight home past this distance, instead of walking. */
const RESET_WALK_LIMIT = 8;

/** The player fields creatures need. The world's players satisfy this. */
export interface CreatureTarget {
  id: number;
  state: SimState;
  derived: Derived;
  gone: boolean;
  /** Creatures currently allowed to attack this player. */
  attackers: number;
}

export interface CreatureHost {
  players: readonly CreatureTarget[];
  /** The players in the boss fight right now, from BossArena. The boss only ever targets or hurts these. */
  readonly fighters: readonly CreatureTarget[];
  /** True while this player is in the boss fight. */
  isFighter(target: CreatureTarget): boolean;
  /** A strike connected. Damage rules live with the rest of combat. */
  bite(creature: Creature, target: CreatureTarget): void;
  /**
   * A boss move reached a player, with knockback away from fromX, fromZ. Goes through the same damage
   * rules as a bite. False if it didn't land, because they were dead or in a roll's safe frames. knock (default 1)
   * multiplies the knockback: the awakening's outer blast throws people 2.4 times as far.
   */
  bossHurt(
    boss: Creature,
    target: CreatureTarget,
    move: BossMoveId,
    damage: number,
    fromX: number,
    fromZ: number,
    knock?: number,
  ): boolean;
  /**
   * Launches one boss projectile from x, z along yaw: a Bit Bolt, a Fork Bomb orb homing on target, or a shard.
   * Combat moves it with the other projectiles, and it only ever hurts fighters.
   */
  bossShot(boss: Creature, x: number, z: number, yaw: number, form: BossShotFormId, target: CreatureTarget | null): void;
  /** Ends every projectile this boss has in the air, when its fight ends. */
  clearBossShots(boss: Creature): void;
  /** Tells players near x, z what the boss is doing. */
  emit(event: GameEvent, x: number, z: number, about: number): void;
}

/** What only a boss needs. Made once per boss, so a fight allocates nothing. */
export class BossState {
  /** The move being wound up or carried out, or -1. */
  move = -1;
  lastMove = -1;
  /** How many times in a row lastMove has been used. */
  repeats = 0;
  /** World time each move may next be picked, by wire id. */
  readyAt = new Float64Array(BOSS_MOVE_COUNT);
  /** Where the move aims: the leap's landing point, or the target's spot when the windup began. */
  aimX = 0;
  aimZ = 0;
  /** Where the boss stood when the windup began, for the leap's flight. */
  fromX = 0;
  fromZ = 0;
  chargeLeft = 0;
  chargeLanded = false;
  /** Players this charge has already reached, so each is hit once. */
  charged = new Set<CreatureTarget>();
  /** A growing shock ring: the stomp's, or the one after a Stack Overflow lands. */
  ringActive = false;
  ringX = 0;
  ringZ = 0;
  ringRadius = 0;
  ringMax = 0;
  ringSpeed = 0;
  ringThickness = 0;
  ringDamage = 0;
  ringMove: BossMoveId = BossMove.Stomp;
  /** Players the ring has already passed. */
  ringed = new Set<CreatureTarget>();
  /** A fight is running. Only BossArena starts and ends one. */
  engaged = false;
  /** 1, then 2 after Root Access at half health. */
  phase: 1 | 2 = 1;
  /** Root Access has happened this fight. */
  ascended = false;
  /** Root Access: it has launched into the sky and will crash down at landX, landZ. */
  launched = false;
  landX = 0;
  landZ = 0;
  /** Root Access crashed down at craterX, craterZ in this fight, leaving a crater (the 'b' bar carries it). */
  cratered = false;
  craterX = 0;
  craterZ = 0;
  /** Players in the fight now, as BossArena counted them. */
  fighters = 0;
  /** The fighter count its health, stance and poise are scaled for (at least 1). */
  scaledFor = 1;
  /** In the sky during a Stack Overflow: nothing can touch it. */
  airborne = false;
  /** Seconds left of standing still after coming back. */
  spawnHold = 0;
  /** A fight started during the spawn hold: the opening roar comes when the hold ends. */
  roarPending = false;
  /** Filled by players' hits; at stanceMax it breaks. */
  stance = 0;
  /** The stance meter's size, which grows with the fighters. */
  stanceMax: number = BOSS_STANCE.max;
  /** World time of the last hit that added stance, for its decay. */
  stanceHitAt = -Infinity;
  /** Collapsed after a stance break. Its mode is Stagger and its timer the seconds left. */
  stunned = false;
  /** The player doing a critical on it right now, if any. Only one at a time. */
  critBy: CreatureTarget | null = null;
  /** A critical's blow already landed on this break, so no second one may follow it. */
  critLanded = false;
  /** Seconds left in which hits add no stance, so it can't be kept down. */
  immuneLeft = 0;
  /** World time before which it can't be poise-staggered again. */
  poiseReadyAt = 0;
  /** Gravity Well: open at wellX, wellZ, collapsing in wellLeft seconds; wellPulled are the players it caught. */
  wellActive = false;
  wellX = 0;
  wellZ = 0;
  wellLeft = 0;
  readonly wellPulled: CreatureTarget[] = [];
  /** Binary Rain glyphs in the air: where each lands and the world time it lands. markCount are in use. */
  readonly markX = new Float64Array(MAX_BOSS_MARKS);
  readonly markZ = new Float64Array(MAX_BOSS_MARKS);
  readonly markAt = new Float64Array(MAX_BOSS_MARKS);
  /** 1 once that glyph has landed. */
  readonly markDone = new Uint8Array(MAX_BOSS_MARKS);
  markCount = 0;
  markRadius = 0;
  markDamage = 0;
  /** Stack Overflow: the player it follows, when it next re-aims, and whether the landing is locked. */
  diveTarget: CreatureTarget | null = null;
  diveAimAt = 0;
  diveLocked = false;

  /** Back to how it is with no fight: one fighter's numbers, nothing in the air. */
  reset(): void {
    this.move = -1;
    this.lastMove = -1;
    this.repeats = 0;
    this.readyAt.fill(0);
    this.chargeLeft = 0;
    this.chargeLanded = false;
    this.charged.clear();
    this.ringActive = false;
    this.ringed.clear();
    this.engaged = false;
    this.phase = 1;
    this.ascended = false;
    this.launched = false;
    this.cratered = false;
    this.fighters = 0;
    this.scaledFor = 1;
    this.airborne = false;
    this.spawnHold = 0;
    this.roarPending = false;
    this.stanceMax = BOSS_STANCE.max;
    this.poiseReadyAt = 0;
    this.wellActive = false;
    this.wellPulled.length = 0;
    this.markCount = 0;
    this.diveTarget = null;
    this.diveLocked = false;
    this.clearStance();
  }

  clearStance(): void {
    this.stance = 0;
    this.stanceHitAt = -Infinity;
    this.stunned = false;
    this.critBy = null;
    this.critLanded = false;
    this.immuneLeft = 0;
  }
}

interface Camp {
  x: number;
  z: number;
  radius: number;
  members: Creature[];
  nextAttackAt: number;
}

function isQuiet(state: { moving: number; dodgeTime: number }): boolean {
  return state.moving < 2 && state.dodgeTime <= 0;
}

export class Creature {
  x = 0;
  z = 0;
  yaw = Math.random() * Math.PI * 2;
  health: number;
  mode: ModeId = Mode.Sleep;
  /** What the browser is told it's doing. */
  visual: CreatureStateId = CreatureState.Idle;
  timer = 0;
  target: CreatureTarget | null = null;
  hasToken = false;
  tokenTimer = 0;
  wanderX = 0;
  wanderZ = 0;
  walking = false;
  pushX = 0;
  pushZ = 0;
  poise = 0;
  lastPoiseHit = -Infinity;
  /** Who hit it, and when, for shared loot. */
  hitters = new Map<CreatureTarget, number>();
  /** Its health when full. kind.health, except for the boss, whose grows with the fighters. */
  maxHealth: number;
  /** The total hit power within a few seconds that makes it stumble. kind.poise, scaled for the boss. */
  poiseMax: number;
  threatX = 0;
  threatZ = 0;
  fleeAngle = 0;
  checkX = 0;
  checkZ = 0;
  checkTimer = STUCK_CHECK_SECONDS;
  stuck = 0;
  detourTimer = 0;
  detourSign = 1;
  circleSign = Math.random() < 0.5 ? 1 : -1;
  packedAt = -1;
  packed = '';
  /** Only set for a boss. */
  readonly boss: BossState | null;

  constructor(
    readonly id: number,
    readonly kindIndex: number,
    readonly kind: CreatureKind,
    readonly camp: Camp,
  ) {
    this.health = kind.health;
    this.maxHealth = kind.health;
    this.poiseMax = kind.poise;
    this.boss = kind.behavior === 'boss' ? new BossState() : null;
    // The boss never sleeps: it's one creature, and its arena decides when it fights.
    if (this.boss) this.mode = Mode.Idle;
  }

  get alive(): boolean {
    return this.mode < Mode.Dead;
  }
}

function isValidTarget(target: CreatureTarget | null): target is CreatureTarget {
  return target !== null && !target.gone && target.state.deadTime <= 0;
}

function angleBetween(from: number, to: number): number {
  let diff = (to - from) % (Math.PI * 2);
  if (diff > Math.PI) diff -= Math.PI * 2;
  else if (diff < -Math.PI) diff += Math.PI * 2;
  return diff;
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

/** Squared distance from a point to the segment from a to b. */
function segmentDistanceSquared(px: number, pz: number, ax: number, az: number, bx: number, bz: number): number {
  const abX = bx - ax;
  const abZ = bz - az;
  const lengthSquared = abX * abX + abZ * abZ;
  const t = lengthSquared > 0 ? Math.max(0, Math.min(1, ((px - ax) * abX + (pz - az) * abZ) / lengthSquared)) : 0;
  const dx = px - (ax + abX * t);
  const dz = pz - (az + abZ * t);
  return dx * dx + dz * dz;
}

/** High enough in a jump to clear the leap's landing and the stomp's ring. */
function isAirborne(state: SimState): boolean {
  return state.jumpTime > 0 && jumpHeight(state.jumpTime) >= JUMP_CLEAR_HEIGHT;
}

function reachOf(kind: CreatureKind): number {
  return kind.biteRange + PLAYER_RADIUS;
}

/** Bulls commit to a charge and take a while to turn, which is what makes them possible to dodge. */
function turnRate(kind: CreatureKind): number {
  if (kind.behavior === 'boss') return BOSS_TURN_RATE;
  return kind.id === 'bull' ? 2.5 : 9;
}

export class CreatureField {
  readonly creatures: Creature[] = [];
  /** The bosses among them, usually one, so a snapshot needn't look through every creature. */
  readonly bosses: Creature[] = [];
  private time = 0;
  private moveChoices: number[] = [];
  private moveWeights: number[] = [];
  private spot = { x: 0, z: 0 };
  /** Fighters nearest first, for the moves that go after several of them. Reused. */
  private order: CreatureTarget[] = [];
  private orderDistances: number[] = [];

  constructor(
    camps: readonly MapCamp[],
    private graces: readonly MapGrace[],
    private host: CreatureHost,
    private random: () => number = Math.random,
  ) {
    let nextId = 1;
    for (const source of camps) {
      const entry = CREATURE_BY_ID.get(source.kind);
      if (!entry) continue;
      const camp: Camp = { x: source.x, z: source.z, radius: source.radius, members: [], nextAttackAt: 0 };
      for (let index = 0; index < source.count; index += 1) {
        const creature = new Creature(nextId++, entry.index, entry.kind, camp);
        camp.members.push(creature);
        this.creatures.push(creature);
        if (creature.boss) this.bosses.push(creature);
        this.placeInCamp(creature);
      }
    }
  }

  private placeInCamp(c: Creature): void {
    const angle = Math.random() * Math.PI * 2;
    // A boss waits in the middle of its arena.
    const distance = c.boss ? 0 : Math.sqrt(Math.random()) * c.camp.radius;
    c.x = c.camp.x + Math.cos(angle) * distance;
    c.z = c.camp.z + Math.sin(angle) * distance;
    this.settle(c);
    c.wanderX = c.x;
    c.wanderZ = c.z;
    c.checkX = c.x;
    c.checkZ = c.z;
  }

  /** Slides along whatever it walked into, and out of a grace's circle. */
  private settle(c: Creature): void {
    collide(c, Math.min(c.kind.radius, LARGEST_COLLISION_RADIUS));
    if (!isHostile(c.kind)) return;
    for (const grace of this.graces) {
      // The boss's own grace has no ward: it stands inside the arena.
      if (isBossGrace(grace)) continue;
      const dx = c.x - grace.x;
      const dz = c.z - grace.z;
      const squared = dx * dx + dz * dz;
      if (squared >= GRACE_WARD * GRACE_WARD) continue;
      const distance = Math.sqrt(squared) || 1;
      c.x = grace.x + (dx / distance) * GRACE_WARD;
      c.z = grace.z + (dz / distance) * GRACE_WARD;
      collide(c, Math.min(c.kind.radius, LARGEST_COLLISION_RADIUS));
    }
  }

  private isWarded(state: SimState): boolean {
    for (const grace of this.graces) {
      if (isBossGrace(grace)) continue;
      const dx = state.x - grace.x;
      const dz = state.z - grace.z;
      if (dx * dx + dz * dz < GRACE_WARD * GRACE_WARD) return true;
    }
    return false;
  }

  /** True if a hunter that's awake is this close. A sleeping one hasn't noticed anyone, so it doesn't count. */
  huntersNear(x: number, z: number, radius: number): boolean {
    for (const c of this.creatures) {
      if (!c.alive || !isHostile(c.kind) || c.mode === Mode.Sleep) continue;
      const dx = c.x - x;
      const dz = c.z - z;
      if (dx * dx + dz * dz <= radius * radius) return true;
    }
    return false;
  }

  step(tickNumber: number): void {
    this.time += TICK_DT;
    const group = tickNumber % 3;
    const sleepGroup = tickNumber % SLEEP_CHECK_TICKS;
    for (const c of this.creatures) {
      // TIMER_EPSILON so a whole number of seconds is a whole number of ticks: the boss is back in exactly 60 s.
      if (c.mode === Mode.Gone) {
        c.timer -= TICK_DT;
        if (c.timer <= TIMER_EPSILON) this.respawn(c);
        continue;
      }
      if (c.mode === Mode.Dead) {
        c.timer -= TICK_DT;
        if (c.timer <= TIMER_EPSILON) {
          c.mode = Mode.Gone;
          c.timer = Math.max(0, c.kind.respawnSeconds - CORPSE_SECONDS);
        }
        continue;
      }
      if (c.mode === Mode.Sleep) {
        if (c.id % SLEEP_CHECK_TICKS === sleepGroup && this.anyPlayerWithin(c, SLEEP_RADIUS)) this.startIdle(c);
        continue;
      }
      // One boss is cheap, so it thinks every tick: its moves are timed to the tick.
      if (c.boss) {
        this.runBoss(c, c.boss);
        continue;
      }
      if (c.id % 3 === group) {
        this.separate(c);
        if (c.kind.behavior === 'hunter') this.decideHunter(c);
        else this.decidePrey(c);
      }
      this.act(c);
    }
  }

  private respawn(c: Creature): void {
    if (c.boss) {
      this.bossRespawn(c, c.boss);
      return;
    }
    c.health = c.kind.health;
    c.mode = Mode.Sleep;
    c.visual = CreatureState.Idle;
    c.target = null;
    c.hasToken = false;
    c.poise = 0;
    c.stuck = 0;
    c.pushX = 0;
    c.pushZ = 0;
    c.hitters.clear();
    this.placeInCamp(c);
  }

  private anyPlayerWithin(c: Creature, range: number): boolean {
    const squared = range * range;
    for (const player of this.host.players) {
      const dx = player.state.x - c.x;
      const dz = player.state.z - c.z;
      if (dx * dx + dz * dz <= squared) return true;
    }
    return false;
  }

  private nearestLivingPlayer(c: Creature, range: number): CreatureTarget | null {
    let best: CreatureTarget | null = null;
    let bestSquared = range * range;
    for (const player of this.host.players) {
      if (player.state.deadTime > 0) continue;
      const dx = player.state.x - c.x;
      const dz = player.state.z - c.z;
      const squared = dx * dx + dz * dz;
      if (squared > bestSquared) continue;
      if (isHostile(c.kind) && this.isWarded(player.state)) continue;
      // Prey outruns any player, so a careful walk is how a melee weapon ever gets close enough.
      if (c.kind.behavior === 'prey' && isQuiet(player.state) && squared > range * range * QUIET_SHARE * QUIET_SHARE) continue;
      best = player;
      bestSquared = squared;
    }
    return best;
  }

  /** Pushes apart from a few close neighbors. Only worked out on decision ticks. */
  private separate(c: Creature): void {
    let pushX = 0;
    let pushZ = 0;
    let found = 0;
    for (const other of this.creatures) {
      if (other === c || !other.alive) continue;
      const limit = c.kind.radius + other.kind.radius + 0.3;
      const dx = c.x - other.x;
      const dz = c.z - other.z;
      if (dx > limit || dx < -limit || dz > limit || dz < -limit) continue;
      const squared = dx * dx + dz * dz;
      if (squared >= limit * limit) continue;
      const distance = Math.sqrt(squared) || 0.01;
      pushX += (dx || 0.01) / distance;
      pushZ += dz / distance;
      found += 1;
      if (found >= SEPARATION_NEIGHBORS) break;
    }
    c.pushX = pushX * SEPARATION_SPEED;
    c.pushZ = pushZ * SEPARATION_SPEED;
  }

  private releaseToken(c: Creature): void {
    if (c.hasToken && c.target) c.target.attackers = Math.max(0, c.target.attackers - 1);
    c.hasToken = false;
  }

  private setTarget(c: Creature, target: CreatureTarget | null): void {
    if (c.target !== target) this.releaseToken(c);
    c.target = target;
  }

  private tryToken(c: Creature, target: CreatureTarget): boolean {
    if (c.hasToken) return true;
    if (target.attackers >= MAX_ATTACKERS_PER_PLAYER) return false;
    if (this.time < c.camp.nextAttackAt) return false;
    for (const mate of c.camp.members) {
      if (mate.hasToken) return false;
    }
    target.attackers += 1;
    c.hasToken = true;
    c.tokenTimer = TOKEN_SECONDS;
    return true;
  }

  private startIdle(c: Creature): void {
    this.setTarget(c, null);
    c.mode = Mode.Idle;
    c.walking = false;
    c.timer = WANDER_PAUSE_MIN * Math.random();
    c.stuck = 0;
  }

  private startAlert(c: Creature, target: CreatureTarget): void {
    this.setTarget(c, target);
    c.mode = Mode.Alert;
    c.timer = ALERT_SECONDS;
    this.resetProgress(c);
  }

  private alertPack(c: Creature, target: CreatureTarget): void {
    for (const mate of c.camp.members) {
      if (mate === c || (mate.mode !== Mode.Idle && mate.mode !== Mode.Sleep)) continue;
      const dx = mate.x - c.x;
      const dz = mate.z - c.z;
      if (dx * dx + dz * dz <= PACK_RADIUS * PACK_RADIUS) this.startAlert(mate, target);
    }
  }

  private startReturn(c: Creature): void {
    this.setTarget(c, null);
    c.mode = Mode.Return;
    c.hitters.clear();
    this.resetProgress(c);
  }

  private startFlee(c: Creature, fromX: number, fromZ: number): void {
    if (c.mode === Mode.Stagger) {
      c.threatX = fromX;
      c.threatZ = fromZ;
      return;
    }
    c.mode = Mode.Flee;
    c.timer = FLEE_SECONDS;
    c.threatX = fromX;
    c.threatZ = fromZ;
    c.fleeAngle = (Math.random() - 0.5) * 1;
    this.resetProgress(c);
  }

  private fleeHerd(c: Creature, fromX: number, fromZ: number): void {
    this.startFlee(c, fromX, fromZ);
    for (const mate of c.camp.members) {
      if (mate === c || !mate.alive) continue;
      const dx = mate.x - c.x;
      const dz = mate.z - c.z;
      if (dx * dx + dz * dz <= PACK_RADIUS * PACK_RADIUS) this.startFlee(mate, fromX, fromZ);
    }
  }

  private homeDistanceSquared(c: Creature): number {
    const dx = c.x - c.camp.x;
    const dz = c.z - c.camp.z;
    return dx * dx + dz * dz;
  }

  private decideHunter(c: Creature): void {
    const { kind } = c;
    switch (c.mode) {
      case Mode.Idle: {
        const target = this.nearestLivingPlayer(c, kind.aggro);
        if (target && !segmentBlocked(c.x, c.z, target.state.x, target.state.z)) {
          this.startAlert(c, target);
          this.alertPack(c, target);
        } else if (!this.anyPlayerWithin(c, STAY_AWAKE_RADIUS)) {
          c.mode = Mode.Sleep;
          c.visual = CreatureState.Idle;
        }
        break;
      }
      case Mode.Chase:
      case Mode.Circle: {
        if (!isValidTarget(c.target) || this.isWarded(c.target.state)) {
          const next = this.nearestLivingPlayer(c, kind.aggro);
          if (next) this.setTarget(c, next);
          else {
            this.startReturn(c);
            break;
          }
        }
        if (this.homeDistanceSquared(c) > kind.leash * kind.leash) {
          this.startReturn(c);
          break;
        }
        const target = c.target!;
        const dx = target.state.x - c.x;
        const dz = target.state.z - c.z;
        const distance = Math.sqrt(dx * dx + dz * dz);
        const isPack = kind.id === 'wolf';
        const engageAt = isPack ? CIRCLE_RADIUS + 1 : reachOf(kind) + 1;
        if (c.hasToken) {
          c.tokenTimer -= TICK_DT * 3;
          if (c.tokenTimer <= 0) this.releaseToken(c);
        } else if (distance <= engageAt) {
          this.tryToken(c, target);
        }
        if (c.hasToken) c.mode = Mode.Chase;
        else if (isPack && distance <= engageAt) c.mode = Mode.Circle;
        else if (c.mode === Mode.Circle && distance > CIRCLE_RADIUS + 3) c.mode = Mode.Chase;
        break;
      }
      case Mode.Windup:
      case Mode.Recover:
        if (!isValidTarget(c.target)) this.startReturn(c);
        break;
      default:
        break;
    }
  }

  private decidePrey(c: Creature): void {
    const { kind } = c;
    if (c.mode === Mode.Idle) {
      const threat = this.nearestLivingPlayer(c, kind.aggro);
      if (threat) this.fleeHerd(c, threat.state.x, threat.state.z);
      else if (!this.anyPlayerWithin(c, STAY_AWAKE_RADIUS)) {
        c.mode = Mode.Sleep;
        c.visual = CreatureState.Idle;
      }
    } else if (c.mode === Mode.Flee) {
      if (this.homeDistanceSquared(c) > kind.leash * kind.leash) {
        this.startReturn(c);
        return;
      }
      const threat = this.nearestLivingPlayer(c, kind.aggro * 1.5);
      if (threat) {
        c.threatX = threat.state.x;
        c.threatZ = threat.state.z;
        c.timer = FLEE_SECONDS;
      }
    }
  }

  private act(c: Creature): void {
    switch (c.mode) {
      case Mode.Idle:
        this.actIdle(c);
        break;
      case Mode.Alert:
        c.visual = CreatureState.Idle;
        this.faceTarget(c);
        c.timer -= TICK_DT;
        if (c.timer <= 0) {
          c.mode = Mode.Chase;
          this.resetProgress(c);
        }
        break;
      case Mode.Chase:
        this.actChase(c);
        break;
      case Mode.Circle:
        this.actCircle(c);
        break;
      case Mode.Windup:
        c.visual = CreatureState.Windup;
        c.timer -= TICK_DT;
        if (c.timer > Math.min(FACING_LOCK_SECONDS, c.kind.windup / 2)) this.faceTarget(c);
        if (c.timer <= 0) this.strike(c);
        break;
      case Mode.Strike:
        c.visual = CreatureState.Strike;
        c.timer -= TICK_DT;
        c.x += Math.sin(c.yaw) * STRIKE_LUNGE_SPEED * TICK_DT;
        c.z += Math.cos(c.yaw) * STRIKE_LUNGE_SPEED * TICK_DT;
        this.settle(c);
        if (c.timer <= 0) {
          this.releaseToken(c);
          c.mode = Mode.Recover;
          c.timer = c.kind.recovery;
        }
        return;
      case Mode.Recover:
        c.visual = CreatureState.Recover;
        c.timer -= TICK_DT;
        if (c.timer <= 0) {
          c.mode = Mode.Chase;
          this.resetProgress(c);
        }
        break;
      case Mode.Stagger:
        c.visual = CreatureState.Stagger;
        c.timer -= TICK_DT;
        if (c.timer <= 0) this.endStagger(c);
        break;
      case Mode.Return:
        this.actReturn(c);
        break;
      case Mode.Flee:
        this.actFlee(c);
        break;
      default:
        return;
    }
    if (c.mode !== Mode.Windup && (c.pushX !== 0 || c.pushZ !== 0)) {
      c.x += c.pushX * TICK_DT;
      c.z += c.pushZ * TICK_DT;
      this.settle(c);
    }
  }

  private endStagger(c: Creature): void {
    if (c.kind.behavior === 'prey') {
      c.mode = Mode.Flee;
      c.timer = FLEE_SECONDS;
      this.resetProgress(c);
    } else if (isValidTarget(c.target)) {
      c.mode = Mode.Chase;
      this.resetProgress(c);
    } else {
      this.startReturn(c);
    }
  }

  private actIdle(c: Creature): void {
    c.timer -= TICK_DT;
    if (c.walking) {
      const dx = c.wanderX - c.x;
      const dz = c.wanderZ - c.z;
      // A spot behind a tree is never reached, so walking also gives up when the timer runs out.
      if (dx * dx + dz * dz < 0.25 || c.timer <= 0) {
        c.walking = false;
        c.timer = WANDER_PAUSE_MIN + Math.random() * (WANDER_PAUSE_MAX - WANDER_PAUSE_MIN);
        c.visual = CreatureState.Idle;
      } else {
        this.steer(c, dx, dz, c.kind.walkSpeed);
        c.visual = CreatureState.Walk;
      }
    } else if (c.timer <= 0) {
      const angle = Math.random() * Math.PI * 2;
      const distance = Math.sqrt(Math.random()) * c.camp.radius;
      c.wanderX = c.camp.x + Math.cos(angle) * distance;
      c.wanderZ = c.camp.z + Math.sin(angle) * distance;
      c.walking = true;
      c.timer = 6;
    } else {
      c.visual = CreatureState.Idle;
    }
  }

  private actChase(c: Creature): void {
    const target = c.target;
    if (!isValidTarget(target)) {
      c.visual = CreatureState.Idle;
      return;
    }
    const dx = target.state.x - c.x;
    const dz = target.state.z - c.z;
    const squared = dx * dx + dz * dz;
    const reach = reachOf(c.kind);
    if (c.hasToken && squared <= (reach * 0.9) ** 2) {
      c.mode = Mode.Windup;
      c.timer = c.kind.windup;
      c.visual = CreatureState.Windup;
      c.camp.nextAttackAt = this.time + PACK_ATTACK_GAP_SECONDS;
      return;
    }
    if (squared <= (reach * 0.75) ** 2) {
      // Waiting its turn right next to the player.
      this.faceTarget(c);
      c.visual = CreatureState.Idle;
      this.resetProgress(c);
      return;
    }
    this.travel(c, dx, dz, c.kind.runSpeed);
    c.visual = CreatureState.Run;
    this.watchProgress(c);
  }

  private actCircle(c: Creature): void {
    const target = c.target;
    if (!isValidTarget(target)) {
      c.visual = CreatureState.Idle;
      return;
    }
    const dx = target.state.x - c.x;
    const dz = target.state.z - c.z;
    const distance = Math.sqrt(dx * dx + dz * dz) || 0.01;
    // Around the player, drifting back to the circle's edge.
    const toEdge = (distance - CIRCLE_RADIUS) * 0.5;
    const moveX = (dx / distance) * toEdge - (dz / distance) * c.circleSign;
    const moveZ = (dz / distance) * toEdge + (dx / distance) * c.circleSign;
    const length = Math.sqrt(moveX * moveX + moveZ * moveZ) || 1;
    c.x += (moveX / length) * c.kind.walkSpeed * 1.4 * TICK_DT;
    c.z += (moveZ / length) * c.kind.walkSpeed * 1.4 * TICK_DT;
    this.settle(c);
    this.faceTarget(c);
    c.visual = CreatureState.Walk;
    if (Math.random() < TICK_DT / 4) c.circleSign = -c.circleSign;
  }

  private actReturn(c: Creature): void {
    const dx = c.camp.x - c.x;
    const dz = c.camp.z - c.z;
    c.health = Math.min(c.kind.health, c.health + c.kind.health * RETURN_HEAL_PER_SECOND * TICK_DT);
    if (dx * dx + dz * dz <= Math.max(1, c.camp.radius) ** 2) {
      this.startIdle(c);
      return;
    }
    this.travel(c, dx, dz, Math.max(c.kind.walkSpeed, c.kind.runSpeed * 0.5));
    c.visual = CreatureState.Walk;
    this.watchProgress(c);
  }

  private actFlee(c: Creature): void {
    c.timer -= TICK_DT;
    if (c.timer <= 0) {
      this.startIdle(c);
      return;
    }
    const dx = c.x - c.threatX;
    const dz = c.z - c.threatZ;
    const away = Math.atan2(dx, dz) + c.fleeAngle;
    this.travel(c, Math.sin(away), Math.cos(away), c.kind.runSpeed);
    c.visual = CreatureState.Run;
    this.watchProgress(c);
  }

  /** Turns toward a heading, trying a side step while stuck, and moves the way it's facing. */
  private travel(c: Creature, dx: number, dz: number, speed: number): void {
    if (c.detourTimer > 0) {
      c.detourTimer -= TICK_DT;
      const cos = Math.SQRT1_2;
      const sin = Math.SQRT1_2 * c.detourSign;
      const rotatedX = dx * cos + dz * sin;
      dz = -dx * sin + dz * cos;
      dx = rotatedX;
    }
    this.steer(c, dx, dz, speed);
  }

  private steer(c: Creature, dx: number, dz: number, speed: number): void {
    const wanted = Math.atan2(dx, dz);
    const maxTurn = turnRate(c.kind) * TICK_DT;
    const diff = angleBetween(c.yaw, wanted);
    c.yaw += Math.max(-maxTurn, Math.min(maxTurn, diff));
    c.x += Math.sin(c.yaw) * speed * TICK_DT;
    c.z += Math.cos(c.yaw) * speed * TICK_DT;
    this.settle(c);
  }

  private faceTarget(c: Creature): void {
    if (!c.target) return;
    this.facePoint(c, c.target.state.x, c.target.state.z);
  }

  private facePoint(c: Creature, x: number, z: number): void {
    if (x === c.x && z === c.z) return;
    const wanted = Math.atan2(x - c.x, z - c.z);
    const maxTurn = turnRate(c.kind) * TICK_DT;
    const diff = angleBetween(c.yaw, wanted);
    c.yaw += Math.max(-maxTurn, Math.min(maxTurn, diff));
  }

  private resetProgress(c: Creature): void {
    c.checkX = c.x;
    c.checkZ = c.z;
    c.checkTimer = STUCK_CHECK_SECONDS;
  }

  /** There is no pathfinding: a creature that isn't getting anywhere tries a side step, then gives up. */
  private watchProgress(c: Creature): void {
    c.checkTimer -= TICK_DT;
    if (c.checkTimer > 0) return;
    const dx = c.x - c.checkX;
    const dz = c.z - c.checkZ;
    this.resetProgress(c);
    if (dx * dx + dz * dz >= STUCK_MIN_PROGRESS * STUCK_MIN_PROGRESS) {
      c.stuck = 0;
      return;
    }
    c.stuck += 1;
    // A cornered animal keeps trying: going home would heal it and forget who hit it.
    if (c.stuck < STUCK_LIMIT || c.mode === Mode.Flee) {
      c.detourTimer = STUCK_CHECK_SECONDS;
      c.detourSign = Math.random() < 0.5 ? 1 : -1;
    } else if (c.mode === Mode.Return) {
      this.startIdle(c);
    } else {
      this.startReturn(c);
    }
  }

  private strike(c: Creature): void {
    c.mode = Mode.Strike;
    c.timer = STRIKE_SECONDS;
    c.visual = CreatureState.Strike;
    const target = c.target;
    if (!isValidTarget(target)) return;
    const dx = target.state.x - c.x;
    const dz = target.state.z - c.z;
    const squared = dx * dx + dz * dz;
    const reach = reachOf(c.kind) + BITE_TOLERANCE;
    if (squared > reach * reach) return;
    if (squared > 1) {
      const distance = Math.sqrt(squared);
      const facing = (dx * Math.sin(c.yaw) + dz * Math.cos(c.yaw)) / distance;
      if (facing < BITE_FACING_COS) return;
    }
    this.host.bite(c, target);
  }

  /** A player's hit landed and it survived. */
  onHit(c: Creature, attacker: CreatureTarget, poiseBroke: boolean): void {
    if (c.boss) {
      this.bossOnHit(c, c.boss, attacker, poiseBroke);
      return;
    }
    if (c.kind.behavior === 'prey') {
      if (poiseBroke) {
        c.mode = Mode.Stagger;
        c.timer = STAGGER_CREATURE_SECONDS;
      }
      this.fleeHerd(c, attacker.state.x, attacker.state.z);
      return;
    }
    if (poiseBroke) {
      this.releaseToken(c);
      if (!isValidTarget(c.target)) this.setTarget(c, attacker);
      c.mode = Mode.Stagger;
      c.timer = STAGGER_CREATURE_SECONDS;
      return;
    }
    if (c.mode === Mode.Sleep || c.mode === Mode.Idle) {
      this.startAlert(c, attacker);
      this.alertPack(c, attacker);
    } else if (c.mode === Mode.Return) {
      // Going home heals it, so being shot from past its leash doesn't bring it back out.
      const dx = attacker.state.x - c.camp.x;
      const dz = attacker.state.z - c.camp.z;
      if (dx * dx + dz * dz <= c.kind.leash * c.kind.leash) this.startAlert(c, attacker);
    }
  }

  onDeath(c: Creature): void {
    if (c.boss) this.bossStopEverything(c, c.boss);
    this.setTarget(c, null);
    c.mode = Mode.Dead;
    c.visual = CreatureState.Dead;
    c.timer = CORPSE_SECONDS;
    c.health = 0;
  }

  /*
   * The boss, Hartlof The Bull. It runs its own loop every tick: pick a move that fits the distance, wind it up where
   * everyone can see, strike, then stand still for a moment. It only ever looks at fighters (host.fighters), so
   * nobody outside its arena is targeted or hurt. BossArena (arena.ts) starts and ends its fights and scales it.
   */

  private homeDistanceSquaredOf(c: Creature, x: number, z: number): number {
    const dx = x - c.camp.x;
    const dz = z - c.camp.z;
    return dx * dx + dz * dz;
  }

  /** A living player in the fight. */
  private isFighterTarget(target: CreatureTarget | null): target is CreatureTarget {
    return isValidTarget(target) && this.host.isFighter(target);
  }

  /** The nearest living fighter, or null. */
  private nearestFighter(c: Creature): CreatureTarget | null {
    let best: CreatureTarget | null = null;
    let bestSquared = Infinity;
    for (const player of this.host.fighters) {
      if (!isValidTarget(player)) continue;
      const dx = player.state.x - c.x;
      const dz = player.state.z - c.z;
      const squared = dx * dx + dz * dz;
      if (squared >= bestSquared) continue;
      best = player;
      bestSquared = squared;
    }
    return best;
  }

  private farthestFighterDistance(c: Creature): number {
    let farthest = 0;
    for (const player of this.host.fighters) {
      if (!isValidTarget(player)) continue;
      const dx = player.state.x - c.x;
      const dz = player.state.z - c.z;
      farthest = Math.max(farthest, dx * dx + dz * dz);
    }
    return Math.sqrt(farthest);
  }

  /** Fills this.order with the living fighters, nearest first. Reuses its arrays: it runs once per move. */
  private sortFighters(c: Creature): number {
    const order = this.order;
    const distances = this.orderDistances;
    let count = 0;
    for (const player of this.host.fighters) {
      if (!isValidTarget(player)) continue;
      const dx = player.state.x - c.x;
      const dz = player.state.z - c.z;
      const squared = dx * dx + dz * dz;
      let spot = count;
      while (spot > 0 && distances[spot - 1] > squared) {
        order[spot] = order[spot - 1];
        distances[spot] = distances[spot - 1];
        spot -= 1;
      }
      order[spot] = player;
      distances[spot] = squared;
      count += 1;
    }
    order.length = count;
    distances.length = count;
    return count;
  }

  /** Pulls a point in to within the boss's leash of its home, and out of any wall. */
  private clampToLeash(c: Creature, x: number, z: number): void {
    const hx = x - c.camp.x;
    const hz = z - c.camp.z;
    const fromHome = Math.sqrt(hx * hx + hz * hz);
    if (fromHome > c.kind.leash) {
      x = c.camp.x + (hx / fromHome) * c.kind.leash;
      z = c.camp.z + (hz / fromHome) * c.kind.leash;
    }
    this.spot.x = x;
    this.spot.z = z;
    collide(this.spot, LARGEST_COLLISION_RADIUS);
  }

  /** Its damage for this many fighters. knock multiplies the knockback (1 for every move but the awakening's outer blast). */
  private scaledHurt(
    c: Creature,
    b: BossState,
    player: CreatureTarget,
    move: BossMoveId,
    damage: number,
    fromX: number,
    fromZ: number,
    knock = 1,
  ): boolean {
    return this.host.bossHurt(c, player, move, Math.round(damage * bossDamageScale(b.fighters)), fromX, fromZ, knock);
  }

  /* The fight, as BossArena runs it. */

  /** True while a fight is running. */
  isFighting(c: Creature): boolean {
    return c.boss !== null && c.boss.engaged && c.alive;
  }

  /** In the sky during a Stack Overflow: it can't be hit, targeted, staggered or critted. */
  untouchable(c: Creature): boolean {
    return c.boss !== null && c.boss.airborne;
  }

  /** Whole seconds are worked out by the caller: this is the exact time until a fallen boss comes back, or 0. */
  secondsUntilBack(c: Creature): number {
    if (c.mode === Mode.Dead) return Math.max(0, c.timer) + Math.max(0, c.kind.respawnSeconds - CORPSE_SECONDS);
    if (c.mode === Mode.Gone) return Math.max(0, c.timer);
    return 0;
  }

  /**
   * A fight begins (rule R2): it turns on the nearest fighter, roars, and stands for BOSS_FIGHT.introSeconds before
   * its first move. The big area moves wait BOSS_FIGHT.openingSeconds. Just after coming back it first finishes
   * rising, and roars then.
   */
  startFight(c: Creature): void {
    const b = c.boss;
    if (!b || !c.alive || b.engaged) return;
    b.engaged = true;
    this.setTarget(c, this.nearestFighter(c));
    const opening = this.time + BOSS_FIGHT.openingSeconds;
    b.readyAt[BossMove.GravityWell] = Math.max(b.readyAt[BossMove.GravityWell], opening);
    b.readyAt[BossMove.BinaryRain] = Math.max(b.readyAt[BossMove.BinaryRain], opening);
    b.readyAt[BossMove.MeteorDive] = Math.max(b.readyAt[BossMove.MeteorDive], opening);
    b.readyAt[BossMove.ForkBomb] = Math.max(b.readyAt[BossMove.ForkBomb], opening);
    if (b.stunned) return;
    b.move = -1;
    c.mode = Mode.Alert;
    c.timer = BOSS_FIGHT.introSeconds;
    c.visual = CreatureState.Idle;
    this.resetProgress(c);
    if (b.spawnHold > 0) b.roarPending = true;
    else this.roar(c);
  }

  private roar(c: Creature): void {
    this.host.emit({ k: 'bossRoar', c: c.id, x: round2(c.x), z: round2(c.z) }, c.x, c.z, 0);
  }

  /**
   * The number of fighters changed (rule R4). Health, stance and poise grow or shrink with it, keeping the share of
   * health and stance left, so joining and leaving can't be used to wear it down. 0 fighters changes nothing.
   */
  setFighters(c: Creature, fighters: number): void {
    const b = c.boss;
    if (!b) return;
    b.fighters = fighters;
    if (fighters < 1 || fighters === b.scaledFor || !c.alive) return;
    const maxHealth = bossMaxHealth(fighters);
    c.health = rescaleHealth(c.health, c.maxHealth, maxHealth);
    c.maxHealth = maxHealth;
    const stanceMax = bossStanceMax(fighters);
    b.stance = b.stanceMax > 0 ? Math.min(stanceMax, (b.stance / b.stanceMax) * stanceMax) : 0;
    b.stanceMax = stanceMax;
    c.poiseMax = c.kind.poise * bossPoiseScale(fighters);
    b.scaledFor = fighters;
  }

  /**
   * Nobody left in the fight (rule R6): everything it had going stops, it heals to full at one fighter's numbers,
   * back in phase 1, and walks home. From the sky or far off it is put straight home. The mist stays up.
   */
  endFight(c: Creature): void {
    const b = c.boss;
    if (!b || !c.alive) return;
    const wasAirborne = b.airborne;
    this.bossStopEverything(c, b);
    this.setTarget(c, null);
    b.reset();
    c.maxHealth = bossMaxHealth(1);
    c.health = c.maxHealth;
    c.poiseMax = c.kind.poise;
    c.poise = 0;
    c.hitters.clear();
    if (wasAirborne || this.homeDistanceSquared(c) > RESET_WALK_LIMIT * RESET_WALK_LIMIT) {
      c.x = c.camp.x;
      c.z = c.camp.z;
      this.settle(c);
      c.mode = Mode.Idle;
      c.visual = CreatureState.Idle;
    } else {
      c.mode = Mode.Return;
      c.visual = CreatureState.Walk;
    }
    this.resetProgress(c);
  }

  /** Stops every move and hazard it has going: on death, and when a fight ends. */
  private bossStopEverything(c: Creature, b: BossState): void {
    b.move = -1;
    b.chargeLeft = 0;
    b.charged.clear();
    b.ringActive = false;
    b.ringed.clear();
    this.cancelWell(c, b);
    b.markCount = 0;
    b.airborne = false;
    b.launched = false;
    b.cratered = false;
    b.diveTarget = null;
    b.diveLocked = false;
    b.engaged = false;
    b.spawnHold = 0;
    b.roarPending = false;
    b.clearStance();
    this.host.clearBossShots(c);
  }

  /** A minute after it fell (rule R9): whole again in the middle of its arena, rising before it can act. */
  private bossRespawn(c: Creature, b: BossState): void {
    this.setTarget(c, null);
    b.reset();
    c.maxHealth = bossMaxHealth(1);
    c.health = c.maxHealth;
    c.poiseMax = c.kind.poise;
    c.poise = 0;
    c.stuck = 0;
    c.pushX = 0;
    c.pushZ = 0;
    c.hitters.clear();
    this.placeInCamp(c);
    // Facing the gate, where the next challenger comes in.
    c.yaw = 0;
    c.mode = Mode.Idle;
    c.visual = CreatureState.Idle;
    b.spawnHold = BOSS_FIGHT.spawnSeconds;
    this.host.emit({ k: 'bossSpawn', c: c.id, x: round2(c.x), z: round2(c.z) }, c.x, c.z, 0);
  }

  private runBoss(c: Creature, b: BossState): void {
    // What it has already set off plays out whatever the boss itself is doing.
    if (b.ringActive) this.stepRing(c, b);
    if (b.wellActive) this.stepWell(c, b);
    if (b.markCount > 0) this.stepMarks(c, b);
    if (b.stunned) {
      this.bossStunned(c, b);
      return;
    }
    if (b.spawnHold > 0) {
      c.visual = CreatureState.Idle;
      b.spawnHold -= TICK_DT;
      if (b.spawnHold <= TIMER_EPSILON) {
        b.spawnHold = 0;
        if (b.roarPending) {
          b.roarPending = false;
          this.roar(c);
        }
      }
      return;
    }
    if (b.immuneLeft > 0) b.immuneLeft = Math.max(0, b.immuneLeft - TICK_DT);
    if (b.stance > 0 && this.time - b.stanceHitAt > BOSS_STANCE.decayDelaySeconds) {
      b.stance = Math.max(0, b.stance - BOSS_STANCE.decayPerSecond * TICK_DT);
    }
    switch (c.mode) {
      case Mode.Idle:
      case Mode.Sleep:
        // Its arena starts a fight as soon as someone is in it.
        c.mode = Mode.Idle;
        c.visual = CreatureState.Idle;
        break;
      case Mode.Alert:
        c.visual = CreatureState.Idle;
        this.faceTarget(c);
        c.timer -= TICK_DT;
        if (c.timer <= TIMER_EPSILON) this.bossResume(c);
        break;
      case Mode.Chase:
        this.bossChase(c, b);
        break;
      case Mode.Windup:
        this.bossWindup(c, b);
        break;
      case Mode.Strike:
        this.bossCharge(c, b);
        break;
      case Mode.Recover:
      case Mode.Stagger:
        // No turning here: this is the window for hitting it.
        c.timer -= TICK_DT;
        if (c.timer <= TIMER_EPSILON) this.bossResume(c);
        break;
      case Mode.Return:
        this.bossReturn(c);
        break;
      default:
        break;
    }
  }

  /** After each move it picks the nearest fighter again, so a group shares its attention. */
  private bossResume(c: Creature): void {
    this.setTarget(c, this.nearestFighter(c));
    c.mode = Mode.Chase;
    this.resetProgress(c);
  }

  private bossChase(c: Creature, b: BossState): void {
    if (!this.isFighterTarget(c.target)) this.setTarget(c, this.nearestFighter(c));
    const target = c.target;
    if (!target) {
      c.visual = CreatureState.Idle;
      return;
    }
    // At half health it changes, before anything else, once a fight.
    if (b.phase === 1 && !b.ascended && c.health <= BOSS_MOVES.ascend.atHealthShare * c.maxHealth) {
      this.startBossMove(c, b, BossMove.Ascend, target);
      return;
    }
    const dx = target.state.x - c.x;
    const dz = target.state.z - c.z;
    const distance = Math.sqrt(dx * dx + dz * dz);
    const move = this.chooseMove(c, b, distance);
    if (move >= 0) {
      this.startBossMove(c, b, move as BossMoveId, target);
      return;
    }
    if (distance <= BOSS_MOVES.swipe.reach * BOSS_CLOSE_SHARE) {
      this.faceTarget(c);
      c.visual = CreatureState.Idle;
      return;
    }
    const oldX = c.x;
    const oldZ = c.z;
    const fast = distance > BOSS_RUN_DISTANCE;
    this.steer(c, dx, dz, fast ? c.kind.runSpeed : c.kind.walkSpeed);
    // It holds its arena: a player can't drag it out past its leash.
    if (this.homeDistanceSquared(c) > c.kind.leash * c.kind.leash) {
      c.x = oldX;
      c.z = oldZ;
      c.visual = CreatureState.Idle;
      return;
    }
    c.visual = fast ? CreatureState.Run : CreatureState.Walk;
  }

  /** How likely each move is: the crowd moves more so with a crowd. */
  private moveWeight(id: number, fighters: number): number {
    if (id === BossMove.BinaryRain && fighters >= 3) return 2;
    if (id === BossMove.GravityWell && fighters >= 4) return 2;
    if (id === BossMove.ForkBomb && fighters >= 3) return 2;
    if (id === BossMove.MeteorDive) return 1.5;
    return 1;
  }

  /** A move this phase allows that fits the distance and is off cooldown, never a third time running. -1 if none. */
  private chooseMove(c: Creature, b: BossState, distance: number): number {
    const healthShare = c.health / c.maxHealth;
    let count = 0;
    let total = 0;
    let farthest = -1;
    for (let id = 0; id < BOSS_MOVE_COUNT; id += 1) {
      if (!moveUsable(id, b.phase)) continue;
      const move = BOSS_MOVE_LIST[id];
      if (this.time < b.readyAt[id]) continue;
      let range = distance;
      // Stack Overflow goes for someone far off, so it's measured to the farthest fighter.
      if (id === BossMove.MeteorDive) {
        if (farthest < 0) farthest = this.farthestFighterDistance(c);
        range = farthest;
      }
      if (range < move.minRange || range > move.maxRange) continue;
      if (id === b.lastMove && b.repeats >= 2) continue;
      if (id === BossMove.Stomp && healthShare > BOSS_MOVES.stomp.belowHealthShare) continue;
      const weight = this.moveWeight(id, b.fighters);
      this.moveChoices[count] = id;
      this.moveWeights[count] = weight;
      total += weight;
      count += 1;
    }
    if (count === 0) return -1;
    let roll = this.random() * total;
    for (let index = 0; index < count; index += 1) {
      roll -= this.moveWeights[index];
      if (roll < 0) return this.moveChoices[index];
    }
    return this.moveChoices[count - 1];
  }

  /** Stack Overflow's quarry: someone far away if anyone is, so it crosses the arena, else the nearest. */
  private diveTargetFor(c: Creature, fallback: CreatureTarget): CreatureTarget {
    const far = DIVE_FAR_TARGET * DIVE_FAR_TARGET;
    let count = 0;
    for (const player of this.host.fighters) {
      if (!isValidTarget(player)) continue;
      const dx = player.state.x - c.x;
      const dz = player.state.z - c.z;
      if (dx * dx + dz * dz > far) count += 1;
    }
    if (count === 0) return fallback;
    let pick = Math.min(count - 1, Math.floor(this.random() * count));
    for (const player of this.host.fighters) {
      if (!isValidTarget(player)) continue;
      const dx = player.state.x - c.x;
      const dz = player.state.z - c.z;
      if (dx * dx + dz * dz <= far) continue;
      if (pick === 0) return player;
      pick -= 1;
    }
    return fallback;
  }

  private startBossMove(c: Creature, b: BossState, id: BossMoveId, target: CreatureTarget): void {
    const move = BOSS_MOVE_LIST[id];
    b.move = id;
    b.repeats = id === b.lastMove ? b.repeats + 1 : 1;
    b.lastMove = id;
    b.readyAt[id] = this.time + move.cooldownSeconds * bossCooldownScale(b.fighters, b.phase);
    if (id === BossMove.Ascend) {
      b.ascended = true;
      b.launched = false;
    }
    b.fromX = c.x;
    b.fromZ = c.z;
    let aimX = target.state.x;
    let aimZ = target.state.z;
    let follow = 0;
    if (id === BossMove.Leap) {
      // Picked now, so moving away during the crouch is how to dodge it.
      const { maxDistance } = BOSS_MOVES.leap;
      const dx = aimX - c.x;
      const dz = aimZ - c.z;
      const distance = Math.sqrt(dx * dx + dz * dz);
      if (distance > maxDistance) {
        aimX = c.x + (dx / distance) * maxDistance;
        aimZ = c.z + (dz / distance) * maxDistance;
      }
      // It never lands outside its arena, or inside a wall.
      this.clampToLeash(c, aimX, aimZ);
      aimX = this.spot.x;
      aimZ = this.spot.z;
      if (aimX !== c.x || aimZ !== c.z) c.yaw = Math.atan2(aimX - c.x, aimZ - c.z);
    } else if (id === BossMove.MeteorDive) {
      // The landing starts on its quarry and follows them through the sky until it locks.
      const quarry = this.diveTargetFor(c, target);
      b.diveTarget = quarry;
      b.diveLocked = false;
      b.diveAimAt = this.time + BOSS_MOVES.meteorDive.crouchSeconds;
      b.airborne = false;
      follow = quarry.id;
      this.clampToLeash(c, quarry.state.x, quarry.state.z);
      aimX = round2(this.spot.x);
      aimZ = round2(this.spot.z);
      if (aimX !== c.x || aimZ !== c.z) c.yaw = Math.atan2(aimX - c.x, aimZ - c.z);
    } else {
      // It squares up to the target at once, then (for the moves that track) keeps turning through the windup
      // until it commits. Browsers turn the warning with it, so the warning stays where the hit will land.
      if (aimX !== c.x || aimZ !== c.z) c.yaw = Math.atan2(aimX - c.x, aimZ - c.z);
      // These happen round the boss itself. The awakening's landing isn't known until it launches, so its tell
      // points at the boss too, and 'bossLaunch' says where it will come down.
      if (id === BossMove.GravityWell || id === BossMove.Ascend || id === BossMove.Stomp) {
        aimX = c.x;
        aimZ = c.z;
      }
    }
    b.aimX = aimX;
    b.aimZ = aimZ;
    c.mode = Mode.Windup;
    c.timer = move.windupSeconds;
    c.visual = CreatureState.Windup;
    const tell: GameEvent = {
      k: 'bossTell',
      c: c.id,
      m: id,
      x: round2(c.x),
      z: round2(c.z),
      yaw: round2(c.yaw),
      tx: round2(aimX),
      tz: round2(aimZ),
      t: move.windupSeconds,
    };
    if (follow !== 0) tell.v = follow;
    this.host.emit(tell, c.x, c.z, 0);
  }

  /** The moves that keep turning toward their target through the windup. */
  private tracks(id: number): boolean {
    return id === BossMove.Swipe || id === BossMove.Charge || id === BossMove.Fireballs || id === BossMove.ForkBomb;
  }

  private bossWindup(c: Creature, b: BossState): void {
    c.visual = CreatureState.Windup;
    c.timer -= TICK_DT;
    if (b.move === BossMove.Leap) {
      const { airSeconds } = BOSS_MOVES.leap;
      if (c.timer < airSeconds) {
        // In the air, straight from where it crouched to where it lands. It sails over anything between.
        const through = 1 - Math.max(0, c.timer) / airSeconds;
        c.x = b.fromX + (b.aimX - b.fromX) * through;
        c.z = b.fromZ + (b.aimZ - b.fromZ) * through;
      }
    } else if (b.move === BossMove.MeteorDive) {
      this.diveWindup(c, b);
    } else if (b.move === BossMove.Ascend) {
      this.awakenWindup(c, b);
    } else if (this.tracks(b.move) && c.timer > BOSS_COMMIT_SECONDS && this.isFighterTarget(c.target)) {
      // Tracks the target like a real fighter, but only so fast, and not at all in the last moment: a late
      // sidestep or a roll is how to beat it. The warning on the ground follows this yaw.
      const wanted = Math.atan2(c.target.state.x - c.x, c.target.state.z - c.z);
      const diff = angleBetween(c.yaw, wanted);
      const maxTurn = ((BOSS_TRACK_DEGREES_PER_SECOND * Math.PI) / 180) * TICK_DT;
      c.yaw += Math.max(-maxTurn, Math.min(maxTurn, diff));
    }
    if (c.timer <= TIMER_EPSILON) this.bossStrike(c, b);
  }

  /**
   * Stack Overflow's windup: a crouch, then up out of sight. In the sky its landing follows its quarry, re-aimed
   * every DIVE_AIM_SECONDS ('bossAim'), until lockSeconds before the impact, when it stops with one last 'bossAim'.
   */
  private diveWindup(c: Creature, b: BossState): void {
    const { windupSeconds, crouchSeconds, lockSeconds } = BOSS_MOVES.meteorDive;
    if (!b.airborne) {
      if (c.timer > windupSeconds - crouchSeconds + TIMER_EPSILON) return;
      b.airborne = true;
      b.diveAimAt = this.time;
    }
    if (!b.diveLocked) {
      if (c.timer <= lockSeconds + TIMER_EPSILON) {
        b.diveLocked = true;
        this.diveAim(c, b);
      } else if (this.time >= b.diveAimAt - TIMER_EPSILON) {
        b.diveAimAt = this.time + DIVE_AIM_SECONDS;
        this.diveAim(c, b);
      }
    }
    // Up in the sky over where it will land. Nothing touches it there, and it touches nothing.
    c.x = b.aimX;
    c.z = b.aimZ;
  }

  /**
   * Root Access (the awakening, SPEC2.md 6.1). For gatherSeconds it gathers on the ground, open to hits but with a
   * stance that can't break. Then it launches out of sight: the landing is its target if that's a fighter, else the
   * nearest fighter, else where it stands, pulled inside its leash and out of walls, and it never moves after that,
   * so the red-gold warning players see is exactly where the crash lands. Up there nothing touches it.
   */
  private awakenWindup(c: Creature, b: BossState): void {
    const { windupSeconds, gatherSeconds, impactRadius, outerRadius } = BOSS_MOVES.ascend;
    if (!b.launched) {
      if (c.timer > windupSeconds - gatherSeconds + TIMER_EPSILON) return;
      const target = this.isFighterTarget(c.target) ? c.target : this.nearestFighter(c);
      this.clampToLeash(c, target ? target.state.x : c.x, target ? target.state.z : c.z);
      b.landX = round2(this.spot.x);
      b.landZ = round2(this.spot.z);
      b.aimX = b.landX;
      b.aimZ = b.landZ;
      b.launched = true;
      b.airborne = true;
      this.host.emit(
        {
          k: 'bossLaunch',
          c: c.id,
          m: BossMove.Ascend,
          x: round2(c.x),
          z: round2(c.z),
          tx: b.landX,
          tz: b.landZ,
          t: round2(Math.max(0, c.timer)),
          r: impactRadius,
          r2: outerRadius,
        },
        c.x,
        c.z,
        0,
      );
    }
    // Up in the sky over where it will land.
    c.x = b.landX;
    c.z = b.landZ;
  }

  private diveAim(c: Creature, b: BossState): void {
    const quarry = b.diveTarget;
    if (this.isFighterTarget(quarry)) {
      this.clampToLeash(c, quarry.state.x, quarry.state.z);
      b.aimX = round2(this.spot.x);
      b.aimZ = round2(this.spot.z);
    } else {
      b.diveTarget = null;
    }
    this.host.emit({ k: 'bossAim', c: c.id, m: BossMove.MeteorDive, tx: b.aimX, tz: b.aimZ }, b.aimX, b.aimZ, 0);
  }

  /** The hit moment. The event goes first, so the effect is already on screen when the damage shows. */
  private bossStrike(c: Creature, b: BossState): void {
    const id = b.move as BossMoveId;
    if (id === BossMove.Leap || id === BossMove.MeteorDive) {
      c.x = b.aimX;
      c.z = b.aimZ;
      this.settle(c);
      b.airborne = false;
      b.diveTarget = null;
      b.diveLocked = false;
    } else if (id === BossMove.Ascend) {
      // Down out of the sky onto its marker. Never launched (it can't happen) means it crashes where it stands.
      if (b.launched) {
        c.x = b.landX;
        c.z = b.landZ;
      }
      this.settle(c);
      b.airborne = false;
      b.launched = false;
    }
    this.host.emit({ k: 'bossHit', c: c.id, m: id, x: round2(c.x), z: round2(c.z), yaw: round2(c.yaw) }, c.x, c.z, 0);
    const recover = BOSS_MOVE_LIST[id].recoverSeconds * bossRecoverScale(b.fighters, b.phase);
    switch (id) {
      case BossMove.Swipe:
        this.bossSwipe(c, b);
        break;
      case BossMove.Charge:
        c.mode = Mode.Strike;
        c.visual = CreatureState.Run;
        b.chargeLeft = BOSS_MOVES.charge.length;
        b.chargeLanded = false;
        b.charged.clear();
        return;
      case BossMove.Leap:
        this.bossLand(c, b);
        break;
      case BossMove.Fireballs:
        this.bossFireballs(c, b);
        break;
      case BossMove.Stomp: {
        const { ringMaxRadius, ringSpeed, ringThickness, damage } = BOSS_MOVES.stomp;
        this.startRing(c, b, ringMaxRadius, ringSpeed, ringThickness, damage, BossMove.Stomp);
        break;
      }
      case BossMove.GravityWell:
        this.openWell(c, b);
        // It channels the well, braced and open to hits, until it collapses and a little after.
        this.bossRecover(c, b, BOSS_MOVES.gravityWell.pullSeconds + recover, false);
        return;
      case BossMove.BinaryRain:
        this.binaryRain(c, b);
        break;
      case BossMove.Ascend:
        this.awakenCrash(c, b);
        // It gets up from the crash already awakened, at phase 2's pace.
        this.bossRecover(c, b, BOSS_MOVES.ascend.recoverSeconds * bossRecoverScale(b.fighters, 2), false);
        return;
      case BossMove.MeteorDive:
        this.diveImpact(c, b);
        break;
      case BossMove.ForkBomb:
        this.forkBomb(c, b);
        break;
      default:
        break;
    }
    this.bossRecover(c, b, recover, false);
  }

  private bossRecover(c: Creature, b: BossState, seconds: number, dazed: boolean): void {
    b.move = -1;
    c.mode = Mode.Recover;
    c.timer = seconds;
    c.visual = dazed ? CreatureState.Stagger : CreatureState.Recover;
  }

  private bossSwipe(c: Creature, b: BossState): void {
    const { reach, arcDegrees, damage } = BOSS_MOVES.swipe;
    const limit = reach + PLAYER_RADIUS;
    const edge = Math.cos((arcDegrees * Math.PI) / 360);
    const sin = Math.sin(c.yaw);
    const cos = Math.cos(c.yaw);
    for (const player of this.host.fighters) {
      if (!isValidTarget(player)) continue;
      const dx = player.state.x - c.x;
      const dz = player.state.z - c.z;
      const squared = dx * dx + dz * dz;
      if (squared > limit * limit) continue;
      // Right up against its chest counts as in front.
      if (squared > 1 && (dx * sin + dz * cos) / Math.sqrt(squared) < edge) continue;
      if (segmentBlocked(c.x, c.z, player.state.x, player.state.z)) continue;
      this.scaledHurt(c, b, player, BossMove.Swipe, damage, c.x, c.z);
    }
  }

  private bossLand(c: Creature, b: BossState): void {
    const { landingRadius, damage } = BOSS_MOVES.leap;
    const limit = landingRadius + PLAYER_RADIUS;
    for (const player of this.host.fighters) {
      if (!isValidTarget(player)) continue;
      const dx = player.state.x - c.x;
      const dz = player.state.z - c.z;
      if (dx * dx + dz * dz > limit * limit) continue;
      if (isAirborne(player.state)) continue;
      if (segmentBlocked(c.x, c.z, player.state.x, player.state.z)) continue;
      this.scaledHurt(c, b, player, BossMove.Leap, damage, c.x, c.z);
    }
  }

  private bossFireballs(c: Creature, b: BossState): void {
    const count = fireballCount(b.phase);
    const spread = (BOSS_MOVES.fireballs.spreadDegrees * Math.PI) / 180;
    // From its mouth rather than its middle, where they'd seem to come out of its back.
    const x = c.x + Math.sin(c.yaw) * c.kind.radius * 0.8;
    const z = c.z + Math.cos(c.yaw) * c.kind.radius * 0.8;
    for (let index = 0; index < count; index += 1) {
      this.host.bossShot(c, x, z, c.yaw + (index - (count - 1) / 2) * spread, BossShotForm.Fire, null);
    }
  }

  /** Fork Bomb: slow homing orbs from its horns, each after a different fighter, nearest first. */
  private forkBomb(c: Creature, b: BossState): void {
    const count = forkOrbCount(b.fighters);
    const fighters = this.sortFighters(c);
    const fan = (FORK_FAN_DEGREES * Math.PI) / 180;
    const x = c.x + Math.sin(c.yaw) * c.kind.radius * 0.8;
    const z = c.z + Math.cos(c.yaw) * c.kind.radius * 0.8;
    for (let index = 0; index < count; index += 1) {
      const target = fighters > 0 ? this.order[index % fighters] : null;
      this.host.bossShot(c, x, z, c.yaw + (index - (count - 1) / 2) * fan, BossShotForm.ForkOrb, target);
    }
  }

  /** One tick of running down the locked line. Stops at a wall or its leash. */
  private bossCharge(c: Creature, b: BossState): void {
    const { speed, width, damage, recoverSeconds, missStunSeconds } = BOSS_MOVES.charge;
    c.visual = CreatureState.Run;
    const step = Math.min(speed * TICK_DT, b.chargeLeft);
    const nextX = c.x + Math.sin(c.yaw) * step;
    const nextZ = c.z + Math.cos(c.yaw) * step;
    const leash = c.kind.leash * c.kind.leash;
    const stopped = segmentBlocked(c.x, c.z, nextX, nextZ) || this.homeDistanceSquaredOf(c, nextX, nextZ) > leash;
    if (!stopped) {
      const limit = width / 2 + PLAYER_RADIUS;
      for (const player of this.host.fighters) {
        if (!isValidTarget(player) || b.charged.has(player)) continue;
        if (segmentDistanceSquared(player.state.x, player.state.z, c.x, c.z, nextX, nextZ) > limit * limit) continue;
        // Reached once whether or not it lands: rolling through the bull is a dodge, not a delay.
        b.charged.add(player);
        if (this.scaledHurt(c, b, player, BossMove.Charge, damage, c.x, c.z)) b.chargeLanded = true;
      }
      c.x = nextX;
      c.z = nextZ;
      b.chargeLeft -= step;
    }
    if (stopped || b.chargeLeft <= TIMER_EPSILON) {
      this.settle(c);
      b.charged.clear();
      // A miss leaves it dazed, the easiest opening of the fight. The daze isn't shortened by a crowd.
      const recover = recoverSeconds * bossRecoverScale(b.fighters, b.phase);
      this.bossRecover(c, b, b.chargeLanded ? recover : missStunSeconds, !b.chargeLanded);
    }
  }

  private startRing(c: Creature, b: BossState, max: number, speed: number, thickness: number, damage: number, move: BossMoveId): void {
    b.ringActive = true;
    b.ringX = c.x;
    b.ringZ = c.z;
    b.ringRadius = 0;
    b.ringMax = max;
    b.ringSpeed = speed;
    b.ringThickness = thickness;
    b.ringDamage = damage;
    b.ringMove = move;
    b.ringed.clear();
  }

  /** A shock ring grows; each fighter is checked once, as the front of its band reaches them. */
  private stepRing(c: Creature, b: BossState): void {
    b.ringRadius = Math.min(b.ringMax, b.ringRadius + b.ringSpeed * TICK_DT);
    for (const player of this.host.fighters) {
      if (!isValidTarget(player) || b.ringed.has(player)) continue;
      const dx = player.state.x - b.ringX;
      const dz = player.state.z - b.ringZ;
      const distance = Math.sqrt(dx * dx + dz * dz);
      if (distance - PLAYER_RADIUS > b.ringRadius) continue;
      b.ringed.add(player);
      // Someone who got inside behind the band is past it.
      if (distance + PLAYER_RADIUS < b.ringRadius - b.ringThickness) continue;
      // In the air, or in a roll's safe frames (checked with the damage), it passes under them.
      if (isAirborne(player.state)) continue;
      if (segmentBlocked(b.ringX, b.ringZ, player.state.x, player.state.z)) continue;
      this.scaledHurt(c, b, player, b.ringMove, b.ringDamage, b.ringX, b.ringZ);
    }
    if (b.ringRadius >= b.ringMax) {
      b.ringActive = false;
      b.ringed.clear();
    }
  }

  /** Gravity Well opens where it stands: every fighter in reach who isn't mid-roll is dragged toward it. */
  private openWell(c: Creature, b: BossState): void {
    const { pullRadius, pullSeconds } = BOSS_MOVES.gravityWell;
    b.wellActive = true;
    b.wellX = round2(c.x);
    b.wellZ = round2(c.z);
    b.wellLeft = pullSeconds;
    b.wellPulled.length = 0;
    const limit = pullRadius + PLAYER_RADIUS;
    for (const player of this.host.fighters) {
      if (!isValidTarget(player)) continue;
      const { state } = player;
      if (isInvulnerable(state, player.derived)) continue;
      const dx = state.x - b.wellX;
      const dz = state.z - b.wellZ;
      if (dx * dx + dz * dz > limit * limit) continue;
      if (segmentBlocked(b.wellX, b.wellZ, state.x, state.z)) continue;
      state.pullTime = pullSeconds;
      state.pullX = b.wellX;
      state.pullZ = b.wellZ;
      b.wellPulled.push(player);
    }
  }

  /** The well collapses after pullSeconds, hurting everyone close to it. */
  private stepWell(c: Creature, b: BossState): void {
    b.wellLeft -= TICK_DT;
    if (b.wellLeft > TIMER_EPSILON) return;
    const { blastRadius, damage } = BOSS_MOVES.gravityWell;
    b.wellActive = false;
    b.wellPulled.length = 0;
    this.host.emit({ k: 'bossPulse', c: c.id, m: BossMove.GravityWell, x: b.wellX, z: b.wellZ, r: blastRadius }, b.wellX, b.wellZ, 0);
    const limit = blastRadius + PLAYER_RADIUS;
    for (const player of this.host.fighters) {
      if (!isValidTarget(player)) continue;
      const dx = player.state.x - b.wellX;
      const dz = player.state.z - b.wellZ;
      if (dx * dx + dz * dz > limit * limit) continue;
      if (segmentBlocked(b.wellX, b.wellZ, player.state.x, player.state.z)) continue;
      this.scaledHurt(c, b, player, BossMove.GravityWell, damage, b.wellX, b.wellZ);
    }
  }

  /** A well cut short (stance break, death, the fight ending): the pull stops and it fizzles out harmlessly. */
  private cancelWell(c: Creature, b: BossState): void {
    if (!b.wellActive) return;
    for (const player of b.wellPulled) {
      if (!player.gone) player.state.pullTime = 0;
    }
    b.wellActive = false;
    b.wellPulled.length = 0;
    this.host.emit({ k: 'bossPulse', c: c.id, m: BossMove.GravityWell, x: b.wellX, z: b.wellZ, r: 0 }, b.wellX, b.wellZ, 0);
  }

  /**
   * Binary Rain: a glyph on every fighter's spot (nearest first) plus random extras round the arena. Each lands
   * on its own schedule, which the browser gets in full in 'bossMarks', so the warnings match exactly.
   */
  private binaryRain(c: Creature, b: BossState): void {
    const { markRadius, firstDelay, stagger, maxTargeted, damage } = BOSS_MOVES.binaryRain;
    const fighters = this.sortFighters(c);
    const targeted = Math.min(fighters, maxTargeted);
    const total = Math.min(MAX_BOSS_MARKS, rainMarkCount(targeted, b.phase));
    b.markCount = 0;
    b.markRadius = markRadius;
    b.markDamage = damage;
    for (let index = 0; index < targeted && b.markCount < total; index += 1) {
      const { state } = this.order[index];
      this.addMark(b, round1(state.x), round1(state.z));
    }
    while (b.markCount < total) {
      let x = c.camp.x;
      let z = c.camp.z;
      for (let attempt = 0; attempt < RAIN_TRIES; attempt += 1) {
        const angle = this.random() * Math.PI * 2;
        const distance = Math.sqrt(this.random()) * RAIN_SPREAD_RADIUS;
        x = round1(c.camp.x + Math.cos(angle) * distance);
        z = round1(c.camp.z + Math.sin(angle) * distance);
        if (this.markSpaced(b, x, z)) break;
      }
      this.addMark(b, x, z);
    }
    const spots: number[] = [];
    for (let index = 0; index < b.markCount; index += 1) {
      b.markAt[index] = this.time + firstDelay + index * stagger;
      b.markDone[index] = 0;
      spots.push(b.markX[index], b.markZ[index]);
    }
    this.host.emit({ k: 'bossMarks', c: c.id, m: BossMove.BinaryRain, p: spots, d: firstDelay, s: stagger, r: markRadius }, c.x, c.z, 0);
  }

  private addMark(b: BossState, x: number, z: number): void {
    if (b.markCount >= MAX_BOSS_MARKS) return;
    b.markX[b.markCount] = x;
    b.markZ[b.markCount] = z;
    b.markCount += 1;
  }

  private markSpaced(b: BossState, x: number, z: number): boolean {
    for (let index = 0; index < b.markCount; index += 1) {
      const dx = b.markX[index] - x;
      const dz = b.markZ[index] - z;
      if (dx * dx + dz * dz < RAIN_SPACING * RAIN_SPACING) return false;
    }
    return true;
  }

  /** Glyphs land on schedule. They come from the sky, so a wall or a jump doesn't help: only moving does. */
  private stepMarks(c: Creature, b: BossState): void {
    let pending = 0;
    const limit = b.markRadius + PLAYER_RADIUS;
    for (let index = 0; index < b.markCount; index += 1) {
      if (b.markDone[index] === 1) continue;
      if (b.markAt[index] > this.time + TIMER_EPSILON) {
        pending += 1;
        continue;
      }
      b.markDone[index] = 1;
      const x = b.markX[index];
      const z = b.markZ[index];
      for (const player of this.host.fighters) {
        if (!isValidTarget(player)) continue;
        const dx = player.state.x - x;
        const dz = player.state.z - z;
        if (dx * dx + dz * dz > limit * limit) continue;
        this.scaledHurt(c, b, player, BossMove.BinaryRain, b.markDamage, x, z);
      }
    }
    if (pending === 0) b.markCount = 0;
  }

  /**
   * Root Access crashes down: everyone in the fight within impactRadius takes the full blow, everyone else within
   * outerRadius a lighter one and a much bigger shove, both away from the centre. Jumping doesn't help; a roll's safe
   * frames do (hurt checks them). A wall between shelters. Then it is in phase 2 and the crater stays for the fight.
   */
  private awakenCrash(c: Creature, b: BossState): void {
    const { impactRadius, outerRadius, damage, outerDamage, knockback } = BOSS_MOVES.ascend;
    const inner = impactRadius + PLAYER_RADIUS;
    const outer = outerRadius + PLAYER_RADIUS;
    for (const player of this.host.fighters) {
      if (!isValidTarget(player)) continue;
      const dx = player.state.x - c.x;
      const dz = player.state.z - c.z;
      const squared = dx * dx + dz * dz;
      if (squared > outer * outer) continue;
      if (segmentBlocked(c.x, c.z, player.state.x, player.state.z)) continue;
      if (squared <= inner * inner) this.scaledHurt(c, b, player, BossMove.Ascend, damage, c.x, c.z);
      else this.scaledHurt(c, b, player, BossMove.Ascend, outerDamage, c.x, c.z, knockback);
    }
    b.phase = 2;
    b.cratered = true;
    b.craterX = round2(c.x);
    b.craterZ = round2(c.z);
  }

  /** Stack Overflow lands: a crater (jumping doesn't help), then a shock ring to jump or roll. */
  private diveImpact(c: Creature, b: BossState): void {
    const { impactRadius, damage, ringMaxRadius, ringSpeed, ringThickness, ringDamage } = BOSS_MOVES.meteorDive;
    this.startRing(c, b, ringMaxRadius, ringSpeed, ringThickness, ringDamage, BossMove.MeteorDive);
    const limit = impactRadius + PLAYER_RADIUS;
    for (const player of this.host.fighters) {
      if (!isValidTarget(player)) continue;
      const dx = player.state.x - c.x;
      const dz = player.state.z - c.z;
      if (dx * dx + dz * dz > limit * limit) continue;
      // The crater was their test: the ring that follows doesn't hit them again.
      b.ringed.add(player);
      if (segmentBlocked(c.x, c.z, player.state.x, player.state.z)) continue;
      this.scaledHurt(c, b, player, BossMove.MeteorDive, damage, c.x, c.z);
    }
  }

  private bossReturn(c: Creature): void {
    const dx = c.camp.x - c.x;
    const dz = c.camp.z - c.z;
    if (dx * dx + dz * dz <= 1) {
      c.mode = Mode.Idle;
      c.visual = CreatureState.Idle;
      return;
    }
    this.travel(c, dx, dz, Math.max(c.kind.walkSpeed, c.kind.runSpeed * 0.5));
    c.visual = CreatureState.Walk;
    this.watchProgress(c);
  }

  /*
   * Stance and criticals. World calls addStance with each hit's stagger power, then breakStance if it filled.
   * A critical is started and landed by World; the boss only keeps who claimed it and stays down meanwhile.
   */

  /**
   * Adds a hit's stance. True if that filled it, and World should call breakStance after the hit's event.
   * Root Access's windup and the sky can't be broken.
   */
  addStance(c: Creature, power: number): boolean {
    const b = c.boss;
    if (!b || !c.alive || b.stunned || b.immuneLeft > 0 || b.airborne) return false;
    if (b.move === BossMove.Ascend && c.mode === Mode.Windup) return false;
    b.stance = Math.min(b.stanceMax, b.stance + Math.max(0, power));
    b.stanceHitAt = this.time;
    return b.stance >= b.stanceMax;
  }

  /** True if a hit this hard may stagger it now: for the boss only between moves, and not again too soon. */
  poiseCanBreak(c: Creature): boolean {
    const b = c.boss;
    if (!b) return true;
    if (b.stunned || b.airborne || this.time < b.poiseReadyAt) return false;
    return c.mode === Mode.Chase || c.mode === Mode.Alert || c.mode === Mode.Recover;
  }

  /** It collapses at once, whatever it was doing: a windup, a charge or a leap in the air all stop here. */
  breakStance(c: Creature): void {
    const b = c.boss;
    if (!b || !c.alive || b.stunned || b.airborne) return;
    b.move = -1;
    b.chargeLeft = 0;
    b.charged.clear();
    b.ringActive = false;
    b.ringed.clear();
    // A well cut short fizzles out. Glyphs already falling keep falling.
    this.cancelWell(c, b);
    b.diveTarget = null;
    b.diveLocked = false;
    b.stance = 0;
    b.stunned = true;
    b.critBy = null;
    b.critLanded = false;
    // Cut off mid-leap it drops where it is, so it mustn't end up inside a wall.
    this.settle(c);
    c.mode = Mode.Stagger;
    c.timer = BOSS_STANCE.stunSeconds;
    c.visual = CreatureState.Stagger;
    this.host.emit({ k: 'bossBreak', c: c.id, x: round2(c.x), z: round2(c.z) }, c.x, c.z, 0);
  }

  /** True if a critical may start on it now: stunned, alive and nobody else already doing one. */
  canBeCritted(c: Creature): boolean {
    const b = c.boss;
    return b !== null && c.alive && b.stunned && !b.airborne && b.critBy === null && !b.critLanded;
  }

  /** The stun lasts at least as long as the critical, so it can't get up halfway through the animation. */
  claimCritical(c: Creature, player: CreatureTarget): void {
    const b = c.boss;
    if (!b || !this.canBeCritted(c)) return;
    b.critBy = player;
    c.timer = Math.max(c.timer, CRITICAL_SECONDS);
  }

  isCritBy(c: Creature, player: CreatureTarget): boolean {
    return c.boss !== null && c.boss.critBy === player;
  }

  /** The critical's blow landed: one per break, so nobody can take a second one if the first player leaves. */
  markCritLanded(c: Creature): void {
    if (c.boss) c.boss.critLanded = true;
  }

  /** Stunned: no moving, turning or attacking. It ends on its timer, or when the critical on it ends. */
  private bossStunned(c: Creature, b: BossState): void {
    c.visual = CreatureState.Stagger;
    c.timer = Math.max(0, c.timer - TICK_DT);
    const by = b.critBy;
    if (by) {
      // Gone mid-critical: before the blow the claim is freed so someone else can take it; after it the
      // boss gets up as if the critical had ended, since one break gives one critical.
      if (by.gone || by.state.deadTime > 0) {
        if (b.critLanded) {
          this.bossRise(c, b, BOSS_STANCE.afterCritRecoverSeconds);
          return;
        }
        b.critBy = null;
      } else if (by.state.criticalTime <= 0) {
        this.bossRise(c, b, BOSS_STANCE.afterCritRecoverSeconds);
        return;
      } else {
        return;
      }
    }
    if (c.timer <= TIMER_EPSILON) this.bossRise(c, b, BOSS_RISE_SECONDS);
  }

  private bossRise(c: Creature, b: BossState, recoverSeconds: number): void {
    b.stunned = false;
    b.critBy = null;
    b.stance = 0;
    b.immuneLeft = BOSS_STANCE.immuneSeconds;
    this.host.emit({ k: 'bossRise', c: c.id }, c.x, c.z, 0);
    this.bossRecover(c, b, recoverSeconds, false);
  }

  private bossOnHit(c: Creature, b: BossState, _attacker: CreatureTarget, poiseBroke: boolean): void {
    // Already down: hits do normal damage and nothing else. A move already shown to players always finishes.
    if (b.stunned || !poiseBroke) return;
    if (c.mode !== Mode.Chase && c.mode !== Mode.Alert && c.mode !== Mode.Recover) return;
    c.mode = Mode.Stagger;
    c.timer = BOSS_STAGGER_SECONDS;
    c.visual = CreatureState.Stagger;
    b.poiseReadyAt = this.time + BOSS_FIGHT.poiseImmuneSeconds;
  }
}
