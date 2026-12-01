/**
 * Hartlof The Bull, the professor bull: where it lives, what each of its moves does, how it grows harder with every
 * player in the fight, and how its fight runs. The server runs these numbers and the browser reads the same ones
 * to size its warnings, so a telegraph always matches the hit it warns about. SPEC.md describes each move, and
 * SPEC2.md section 6 its awakening at half health.
 */
import type { Stats } from './classes.js';
import { attackDamage, type WeaponStats } from './combat.js';
import { ARENA } from './layout.js';

export const BOSS_KIND_ID = 'bull_boss';
/** The boss's name, exactly, everywhere a player reads it. shared/creatures.ts uses it for the bull_boss entry. */
export const BOSS_NAME = 'Hartlof The Bull';

/** Under the name on the boss's title card, when a fight begins. */
export const BOSS_EPITHET = 'Professor of the Binary Arts';
/** The title card when it falls. The line under it is the boss's name plus VICTORY_DETAIL. */
export const VICTORY_TITLE = 'CLASS DISMISSED';
export const VICTORY_DETAIL = 'has fallen';

/** The arena circle, from shared/layout.ts. Kept for older code: use ARENA from there in anything new. */
export const BOSS_ARENA = { x: ARENA.x, z: ARENA.z, radius: ARENA.radius } as const;

/** No longer used: the health bar now goes to the players in the fight. Kept so old imports still compile. */
export const BOSS_BAR_RANGE = 40;

/** How the fight around the boss runs. The server keeps all of it; browsers only see its results. */
export const BOSS_FIGHT = {
  /** Seconds from the boss falling to it coming back, mist and all. */
  respawnSeconds: 60,
  /** With no living player left in the fight for this long, it ends: the boss heals and walks home. */
  emptySeconds: 2,
  /** A new fight opens with a roar this long before the first move. */
  introSeconds: 2.2,
  /** After coming back it rises for this long before it can act. */
  spawnSeconds: 3,
  /** Players this close to the arena centre are told how long until a fallen boss returns ('r' in a snapshot). */
  timerRange: 70,
  /** After a poise stagger it can't be poise-staggered again for this long, so a crowd can't keep it reeling. */
  poiseImmuneSeconds: 4,
  /** Big area moves wait this long into a fight before they can first be picked, so it opens with simple ones. */
  openingSeconds: 8,
} as const;

/** Stable ids for the wire. Only ever add to the end. */
export const BossMove = {
  Swipe: 0,
  Charge: 1,
  Leap: 2,
  Fireballs: 3,
  Stomp: 4,
  GravityWell: 5,
  BinaryRain: 6,
  Ascend: 7,
  MeteorDive: 8,
  ForkBomb: 9,
} as const;
export type BossMoveId = (typeof BossMove)[keyof typeof BossMove];
export type BossMoveName =
  | 'swipe'
  | 'charge'
  | 'leap'
  | 'fireballs'
  | 'stomp'
  | 'gravityWell'
  | 'binaryRain'
  | 'ascend'
  | 'meteorDive'
  | 'forkBomb';

/** What a boss projectile looks like and does, as 'bossShot' f. Only ever add to the end. */
export const BossShotForm = {
  /** A glowing bit-orb from Fireballs. Flies straight. */
  Fire: 0,
  /** ForkBomb's big orb. Homes in on a player, then splits in two. */
  ForkOrb: 1,
  /** One half of a split fork orb. Flies straight and fast. */
  ForkShard: 2,
} as const;
export type BossShotFormId = (typeof BossShotForm)[keyof typeof BossShotForm];

interface MoveTiming {
  /** Seconds from 'bossTell' to the hit. Long on purpose: every move must be readable. */
  windupSeconds: number;
  /** Seconds it stands still after the move, open to hits. Scaled by bossRecoverScale. */
  recoverSeconds: number;
  /** Seconds before this move can be picked again. Scaled by bossCooldownScale. */
  cooldownSeconds: number;
  /** The move is only picked while the target is this far away, in meters, from the boss's centre. */
  minRange: number;
  maxRange: number;
  /** Damage to each player it hits (per projectile or glyph for those), before bossDamageScale. */
  damage: number;
  /** The first phase the move is used in. 1 if left out. */
  phase?: 1 | 2;
  /** Never picked by chance: the boss uses it when its own rule says so (the change to phase 2). */
  forced?: boolean;
}

/** A horn sweep in front of it. */
export interface SwipeMove extends MoveTiming {
  /** Meters from the boss's centre, and the full width of the arc in degrees. */
  reach: number;
  arcDegrees: number;
}

/** Lowers its head and runs in a straight line along its yaw at windup end. */
export interface ChargeMove extends MoveTiming {
  /** The lane it runs down: length from its start point, and full width. */
  length: number;
  width: number;
  /** Meters per second while charging. Hits each player at most once per charge. */
  speed: number;
  /** If the charge hit no one it stands dazed this long, in place of recoverSeconds. */
  missStunSeconds: number;
}

/** Jumps and lands on the target point picked when the tell starts (tx, tz). */
export interface LeapMove extends MoveTiming {
  /** Players within this distance of the landing point are hit. */
  landingRadius: number;
  /** Seconds in the air. The windup includes this: it crouches for windupSeconds - airSeconds, then flies. */
  airSeconds: number;
  /** Furthest it will leap; a farther target point is pulled in to this distance. */
  maxDistance: number;
}

/** Spits a fan of glowing bit-orbs along its yaw ("Bit Bolts"). */
export interface FireballsMove extends MoveTiming {
  /** How many in phase 1, and in phase 2. */
  count: number;
  countPhase2: number;
  speed: number;
  range: number;
  /** Degrees between neighbouring orbs, fanned evenly around its yaw. */
  spreadDegrees: number;
  /** Hit radius of each orb, in meters. */
  radius: number;
}

/**
 * Slams the ground and sends out a ring that grows from its centre. A player is hit once when the ring's band
 * passes over them, unless they are mid-jump or mid-roll at that moment.
 */
export interface StompMove extends MoveTiming {
  ringMaxRadius: number;
  /** Meters per second the ring grows. */
  ringSpeed: number;
  /** Width of the dangerous band. */
  ringThickness: number;
  /** Only picked at or below this share of its health. 1 means always. */
  belowHealthShare: number;
}

/**
 * "Gravity Well". At the hit a singularity opens where the boss stands: every fighter within pullRadius who isn't
 * in a roll's safe frames at that moment is dragged toward it (SimState pullTime, pullX, pullZ, at PULL_SPEED in
 * shared/sim.ts) for pullSeconds. Then it collapses ('bossPulse'), hurting everyone within blastRadius who isn't
 * rolling. Running away, or rolling at the opening or at the collapse, beats it. Breaking its stance cancels it.
 */
export interface GravityWellMove extends MoveTiming {
  pullRadius: number;
  pullSeconds: number;
  blastRadius: number;
}

/**
 * "Binary Rain". At the hit it marks the spot where each fighter stands (up to maxTargeted of them) and a few
 * random spots in the arena, and glowing glyph pillars fall on them ('bossMarks'): the first firstDelay seconds
 * after the hit, then one every stagger seconds. Each hurts everyone within markRadius of its spot when it lands.
 * Keep moving and it misses.
 */
export interface BinaryRainMove extends MoveTiming {
  markRadius: number;
  firstDelay: number;
  stagger: number;
  maxTargeted: number;
  /** Random extra marks in phase 1, and in phase 2. */
  extraMarks: number;
  extraMarksPhase2: number;
}

/**
 * "Root Access", its awakening: the change to phase 2. Forced once a fight, as soon as it can act after its health
 * falls to atHealthShare. The whole move is windupSeconds long, from 'bossTell' to its 'bossHit':
 * - gatherSeconds on the ground: it rears and roars while binary dust gathers round it. Its stance can't break.
 * - then it launches straight up out of sight ('bossLaunch'): untouchable, it can't be hit, targeted or locked
 *   onto. The landing is picked at that moment (its target's spot, kept inside the leash) and never moves after.
 * - windupSeconds - gatherSeconds later it crashes down there like a meteor ('bossHit'): everyone within
 *   impactRadius who isn't in a roll's safe frames takes damage; everyone further out but within outerRadius takes
 *   outerDamage and is thrown back knockback times as far as a normal hit. Jumping doesn't help.
 * From the crash on it is in phase 2, and the crater stays for the rest of the fight. recoverSeconds after it.
 */
export interface AscendMove extends MoveTiming {
  gatherSeconds: number;
  impactRadius: number;
  outerRadius: number;
  outerDamage: number;
  /** Multiplies the knockback of the outer blast: the knock direction's length (SimState knockX, knockZ). */
  knockback: number;
  /** Kept for older code: the outer blast's radius, the same as outerRadius. */
  novaRadius: number;
  atHealthShare: number;
}

/**
 * "Stack Overflow", phase 2. It crouches for crouchSeconds, then leaps out of sight. While it's up the landing
 * point follows its target ('bossAim'), until lockSeconds before the impact, when it stops. At the hit it crashes
 * down there: everyone within impactRadius who isn't rolling is hit, and then a shock ring spreads out like the
 * stomp's (jump or roll it). In the air it can't be hit at all.
 */
export interface MeteorDiveMove extends MoveTiming {
  crouchSeconds: number;
  lockSeconds: number;
  impactRadius: number;
  ringMaxRadius: number;
  ringSpeed: number;
  ringThickness: number;
  ringDamage: number;
}

/**
 * "Fork Bomb", phase 2. Launches orbs from its horns, each homing in on a different fighter. An orb that hasn't hit
 * anyone after forkAfterSeconds splits into two fast shards that fly straight, forkSpreadDegrees either side.
 */
export interface ForkBombMove extends MoveTiming {
  /** Orbs with one fighter, plus one for each 3 more, up to maxOrbs. See forkOrbCount. */
  orbs: number;
  maxOrbs: number;
  orbSpeed: number;
  orbTurnDegreesPerSecond: number;
  orbRange: number;
  orbRadius: number;
  forkAfterSeconds: number;
  forkSpreadDegrees: number;
  shardSpeed: number;
  shardRange: number;
  shardRadius: number;
  shardDamage: number;
}

export interface BossMoves {
  swipe: SwipeMove;
  charge: ChargeMove;
  leap: LeapMove;
  fireballs: FireballsMove;
  stomp: StompMove;
  gravityWell: GravityWellMove;
  binaryRain: BinaryRainMove;
  ascend: AscendMove;
  meteorDive: MeteorDiveMove;
  forkBomb: ForkBombMove;
}

export const BOSS_MOVES: BossMoves = {
  swipe: { windupSeconds: 0.9, recoverSeconds: 1.1, cooldownSeconds: 2, minRange: 0, maxRange: 7, damage: 24, reach: 7, arcDegrees: 130 },
  charge: { windupSeconds: 1.3, recoverSeconds: 1.5, cooldownSeconds: 7, minRange: 8, maxRange: 24, damage: 32, length: 24, width: 5, speed: 17, missStunSeconds: 2.5 },
  leap: { windupSeconds: 1.4, recoverSeconds: 1.8, cooldownSeconds: 9, minRange: 7, maxRange: 20, damage: 34, landingRadius: 6.5, airSeconds: 0.8, maxDistance: 20 },
  fireballs: { windupSeconds: 1.1, recoverSeconds: 1.3, cooldownSeconds: 6, minRange: 9, maxRange: 32, damage: 16, count: 3, countPhase2: 5, speed: 10, range: 34, spreadDegrees: 16, radius: 1.2 },
  stomp: { windupSeconds: 1.4, recoverSeconds: 2, cooldownSeconds: 10, minRange: 0, maxRange: 12, damage: 26, ringMaxRadius: 18, ringSpeed: 9, ringThickness: 1.6, belowHealthShare: 1 },
  gravityWell: { windupSeconds: 1.2, recoverSeconds: 1.6, cooldownSeconds: 14, minRange: 0, maxRange: 22, damage: 38, pullRadius: 20, pullSeconds: 2, blastRadius: 7 },
  binaryRain: { windupSeconds: 1.3, recoverSeconds: 1.4, cooldownSeconds: 13, minRange: 0, maxRange: 70, damage: 22, markRadius: 2.6, firstDelay: 1.2, stagger: 0.08, maxTargeted: 24, extraMarks: 4, extraMarksPhase2: 10 },
  ascend: {
    windupSeconds: 6, recoverSeconds: 2.6, cooldownSeconds: 1e9, minRange: 0, maxRange: 1e9, damage: 58, forced: true,
    gatherSeconds: 2.4, impactRadius: 9, outerRadius: 20, outerDamage: 16, knockback: 2.4, novaRadius: 20, atHealthShare: 0.5,
  },
  meteorDive: {
    windupSeconds: 3, recoverSeconds: 2.2, cooldownSeconds: 16, minRange: 10, maxRange: 70, damage: 46, phase: 2,
    crouchSeconds: 0.8, lockSeconds: 0.9, impactRadius: 8, ringMaxRadius: 18, ringSpeed: 10, ringThickness: 1.6, ringDamage: 20,
  },
  forkBomb: {
    windupSeconds: 1.2, recoverSeconds: 1.4, cooldownSeconds: 11, minRange: 6, maxRange: 40, damage: 18, phase: 2,
    orbs: 2, maxOrbs: 6, orbSpeed: 7, orbTurnDegreesPerSecond: 70, orbRange: 40, orbRadius: 1.4, forkAfterSeconds: 1.6,
    forkSpreadDegrees: 28, shardSpeed: 12, shardRange: 18, shardRadius: 1, shardDamage: 12,
  },
};

/** Move names in wire-id order, so BOSS_MOVES[BOSS_MOVE_NAMES[id]] finds a move from an event's m. */
export const BOSS_MOVE_NAMES: readonly BossMoveName[] = [
  'swipe',
  'charge',
  'leap',
  'fireballs',
  'stomp',
  'gravityWell',
  'binaryRain',
  'ascend',
  'meteorDive',
  'forkBomb',
];

/** The move for a wire id, or undefined for an id the browser doesn't know. */
export function bossMoveName(id: number): BossMoveName | undefined {
  return BOSS_MOVE_NAMES[id];
}

/** True if the boss may pick this move by chance in this phase. The phase change is never picked. */
export function moveUsable(id: number, phase: number): boolean {
  const name = BOSS_MOVE_NAMES[id];
  if (!name) return false;
  const move: MoveTiming = BOSS_MOVES[name];
  return !move.forced && (move.phase ?? 1) <= phase;
}

/* Phases. */

/** Phase 2 moves faster: cooldowns and recoveries are multiplied by these on top of the fighter scaling. */
export const BOSS_PHASE_TWO = {
  cooldownScale: 0.8,
  recoverScale: 0.85,
} as const;

/* Scaling with the number of players in the fight. Fighters below 1 count as 1, and above maxFighters as that. */

export const BOSS_SCALING = {
  /** Health with one fighter. The bull_boss entry in shared/creatures.ts says the same. */
  baseHealth: 1400,
  /** Each extra fighter adds this share of baseHealth. */
  healthPerFighter: 0.9,
  /** Each extra fighter adds this share of BOSS_STANCE.max. */
  stancePerFighter: 0.7,
  /** Each extra fighter adds this share of its poise (shared/creatures.ts), the hits it takes before reeling. */
  poisePerFighter: 0.8,
  damagePerFighter: 0.02,
  maxDamageScale: 1.3,
  cooldownPerFighter: 0.03,
  minCooldownScale: 0.55,
  recoverPerFighter: 0.015,
  minRecoverScale: 0.7,
  maxFighters: 60,
} as const;

/** A fighter count as a whole number from 1 to maxFighters. */
export function clampFighters(fighters: number): number {
  if (!Number.isFinite(fighters)) return 1;
  return Math.max(1, Math.min(BOSS_SCALING.maxFighters, Math.floor(fighters)));
}

/** Max health with this many fighters. When the count changes, rescaleHealth keeps the share of health left. */
export function bossMaxHealth(fighters: number): number {
  return Math.round(BOSS_SCALING.baseHealth * (1 + BOSS_SCALING.healthPerFighter * (clampFighters(fighters) - 1)));
}

/** The stance meter's size with this many fighters, so a crowd doesn't keep it down. */
export function bossStanceMax(fighters: number): number {
  return Math.round(BOSS_STANCE.max * (1 + BOSS_SCALING.stancePerFighter * (clampFighters(fighters) - 1)));
}

/** Multiplies the boss's poise from shared/creatures.ts. */
export function bossPoiseScale(fighters: number): number {
  return 1 + BOSS_SCALING.poisePerFighter * (clampFighters(fighters) - 1);
}

/** Multiplies every move's damage. */
export function bossDamageScale(fighters: number): number {
  return Math.min(BOSS_SCALING.maxDamageScale, 1 + BOSS_SCALING.damagePerFighter * (clampFighters(fighters) - 1));
}

/** Multiplies every move's cooldown: a crowd makes it attack more often. */
export function bossCooldownScale(fighters: number, phase: number): number {
  const scale = Math.max(BOSS_SCALING.minCooldownScale, 1 - BOSS_SCALING.cooldownPerFighter * (clampFighters(fighters) - 1));
  return phase >= 2 ? scale * BOSS_PHASE_TWO.cooldownScale : scale;
}

/** Multiplies every move's recovery: a crowd gets shorter openings. */
export function bossRecoverScale(fighters: number, phase: number): number {
  const scale = Math.max(BOSS_SCALING.minRecoverScale, 1 - BOSS_SCALING.recoverPerFighter * (clampFighters(fighters) - 1));
  return phase >= 2 ? scale * BOSS_PHASE_TWO.recoverScale : scale;
}

/** The same share of health at a new max: a fight joined at 60% stays at 60%. Never 0 while it's alive. */
export function rescaleHealth(health: number, oldMax: number, newMax: number): number {
  if (health <= 0 || oldMax <= 0) return Math.max(0, Math.min(newMax, health));
  return Math.max(1, Math.min(newMax, (health / oldMax) * newMax));
}

/** How many Bit Bolts it spits in this phase. */
export function fireballCount(phase: number): number {
  return phase >= 2 ? BOSS_MOVES.fireballs.countPhase2 : BOSS_MOVES.fireballs.count;
}

/** How many glyphs a Binary Rain drops, given how many fighters can be marked. */
export function rainMarkCount(targeted: number, phase: number): number {
  const { maxTargeted, extraMarks, extraMarksPhase2 } = BOSS_MOVES.binaryRain;
  return Math.max(0, Math.min(maxTargeted, Math.floor(targeted))) + (phase >= 2 ? extraMarksPhase2 : extraMarks);
}

/** How many orbs a Fork Bomb launches with this many fighters. */
export function forkOrbCount(fighters: number): number {
  const { orbs, maxOrbs } = BOSS_MOVES.forkBomb;
  return Math.min(maxOrbs, orbs + Math.floor((clampFighters(fighters) - 1) / 3));
}

/* Stance break and critical hits. */

/**
 * The boss's stance. Each player hit on it adds that hit's staggerPower() (shared/combat.ts), so heavy weapons
 * break it in fewer hits. At its max (bossStanceMax, which grows with the fighters) it collapses stunned with a
 * glowing weak point; a player in the window who attacks then does a critical instead of a normal swing. The
 * server keeps all of this; browsers only see 'b'.
 */
export const BOSS_STANCE = {
  /** The meter's size with one fighter. */
  max: 200,
  /** Stance lost per second once decayDelaySeconds have passed without a hit. */
  decayPerSecond: 8,
  decayDelaySeconds: 4,
  /** How long it stays down. */
  stunSeconds: 8,
  /** Meters from the boss's centre (its radius is BOSS_RADIUS) a player can be to start a critical. */
  critWindowRange: 7.5,
  /** Full width of the arc, centred on the boss's yaw (its head), a player must be in. */
  critArcDegrees: 260,
  /** After a critical ends the stun, it gets up and stands still this long before acting. */
  afterCritRecoverSeconds: 2.5,
  /** After a stun ends, hits add no stance for this long, so it can't be kept down. */
  immuneSeconds: 12,
} as const;

/** The boss's body radius in meters, the same as its entry in shared/creatures.ts. */
export const BOSS_RADIUS = 3.2;

/** A critical deals this many times the weapon's attackDamage(), and ends the stun. */
export const CRITICAL_DAMAGE_MULTIPLIER = 6;

export function criticalDamage(weapon: WeaponStats, stats: Stats): number {
  return attackDamage(weapon, stats) * CRITICAL_DAMAGE_MULTIPLIER;
}

/**
 * True when a player at px, pz may start a critical on a boss at bx, bz facing bossYaw (forward is
 * sin(yaw), cos(yaw)). Only the distance and side are checked here; the server also checks the boss is stunned.
 */
export function inCritWindow(bx: number, bz: number, bossYaw: number, px: number, pz: number): boolean {
  const dx = px - bx;
  const dz = pz - bz;
  const squared = dx * dx + dz * dz;
  const range = BOSS_STANCE.critWindowRange;
  if (squared > range * range) return false;
  if (squared < 1e-6) return true;
  const facing = (dx * Math.sin(bossYaw) + dz * Math.cos(bossYaw)) / Math.sqrt(squared);
  return facing >= Math.cos((BOSS_STANCE.critArcDegrees * Math.PI) / 360);
}

/** Stance as sent in 'b': 0..255 of the meter's current size (BOSS_STANCE.max with one fighter). */
export function packStance(stance: number, max: number = BOSS_STANCE.max): number {
  if (!(max > 0)) return 0;
  return Math.max(0, Math.min(255, Math.round((stance / max) * 255)));
}

/** Stun seconds left as sent in 'b': tenths of a second, 0 when standing. */
export function packStunLeft(seconds: number): number {
  return Math.max(0, Math.ceil(seconds * 10));
}
