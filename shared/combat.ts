/**
 * Weapon numbers and damage rules, used by the server to decide what happens and by the browser
 * to predict costs and timing. Tune the game here. See docs/GAME_PLAN.md section 1 for the reasoning.
 */
import { clampVariant, type ClassId, type Stats } from './classes.js';

/** Decides how a hit looks and sounds, so that heavy weapons feel different from a dagger-quick cut. */
export type WeaponStyle = 'heavy' | 'blade' | 'thrust' | 'magic' | 'arrow';
export const WEAPON_STYLES: readonly WeaponStyle[] = ['heavy', 'blade', 'thrust', 'magic', 'arrow'];

export interface MeleeShape {
  /** Meters from the player's center. */
  reach: number;
  /** Full width of the swing in degrees. */
  arcDegrees: number;
  maxTargets: number;
}

export interface ProjectileShape {
  /** Meters per second. */
  speed: number;
  /** Meters before it fizzles out. */
  range: number;
  /** Meters of area damage around the impact. 0 hits one target. */
  splash: number;
  maxTargets: number;
  /** Set on a shot that curves toward a target. */
  homing?: HomingShape;
}

export interface HomingShape {
  /** Slow enough that a creature moving sideways up close can slip it. */
  turnDegreesPerSecond: number;
  /** Full width of the forward cone it may pick a target from. */
  coneDegrees: number;
  /** Meters. */
  acquireRange: number;
}

/** A mass that falls from the sky a moment after the cast and damages everything around where it lands. */
export interface MeteorShape {
  /** Seconds from the cast to the impact, which is the warning everyone gets. */
  delaySeconds: number;
  /** Meters: how far away a target can be chosen. */
  castRange: number;
  coneDegrees: number;
  /** Meters ahead it lands when there's nothing to aim at. */
  aheadDistance: number;
  /** Meters of damage around the impact. */
  radius: number;
  maxTargets: number;
}

/** A wide blade of light released by a swing. maxTargets is how many creatures it cuts before it's spent. */
export interface CrescentShape extends ProjectileShape {
  /** Meters from tip to tip. */
  width: number;
  /** Damage and stagger as shares of the swing's, since it comes on top of the swing. */
  damageShare: number;
  staggerShare: number;
}

export interface WeaponStats {
  label: string;
  style: WeaponStyle;
  governing: 'strength' | 'dexterity' | 'arcane';
  damage: number;
  /** Seconds for the whole attack at Speed 10. */
  attackSeconds: number;
  /** When the hit lands, as a share of the attack. Lines up with the strike pose in client/src/game/armory.ts. */
  hitAt: number;
  /** Stamina, or magic when usesMagic is set. */
  cost: number;
  usesMagic: boolean;
  /** How hard it breaks a creature's balance. */
  stagger: number;
  /** Walking speed multiplier while attacking. */
  attackMoveMultiplier: number;
  melee?: MeleeShape;
  projectile?: ProjectileShape;
  meteor?: MeteorShape;
  crescent?: CrescentShape;
  /**
   * Meters the player ends up forward along their yaw when a critical ends, matching the animation's `travel`
   * in client/src/game/attacks/*.ts (the katana's dash goes right through the boss). Left out for 0.
   * stepPlayer applies it, then collide(), on the step criticalTime reaches 0, so server and prediction agree.
   */
  criticalTravel?: number;
  /** The weapon's heavy attack (right mouse button, R2/RT). Every weapon a player can hold has one. */
  heavy?: HeavyAttack;
}

/** How long a critical lasts, in seconds. */
export const CRITICAL_SECONDS = 2.8;
/** Where in a critical the damage lands, as a share of its length. */
export const CRITICAL_IMPACT_AT = 0.6;
/** The value of criticalTime at the impact moment: the server deals the damage on the step it crosses this. */
export const CRITICAL_IMPACT_TIME = CRITICAL_SECONDS * (1 - CRITICAL_IMPACT_AT);

/* ---------- Heavy attacks ---------- */

/**
 * Stable ids for the wire: 'heavy'.h, 'shot'.hv and 'hit'.hv in shared/protocol.ts. Only ever add to the end.
 * One heavy per weapon a player can hold (shared/classes.ts WEAPON_CHOICES).
 */
export const HeavyId = {
  /** War hammer: an overhead slam that cracks the ground in a ring of binary runes. */
  Bitquake: 0,
  /** Katana: a crescent wave of binary light that flies forward and cuts everything in a line. */
  CrescentBit: 1,
  /** Longbow: a drawn-out shot of light that pierces a line of enemies. */
  PiercingBit: 2,
  /** Magic staff: a lance of scrolling ones and zeros, instant, straight ahead. */
  BinaryLance: 3,
  /** Wand and tome: a fan of homing bolts shared out among the enemies in front. */
  BitSwarm: 4,
  /** Quarterstaff: a spinning sweep of cipher light all round the caster. */
  CipherWhirl: 5,
} as const;
export type HeavyIdValue = (typeof HeavyId)[keyof typeof HeavyId];

/**
 * How a heavy's blow reaches things. The server runs each kind (SPEC2.md section 3.4):
 * - burst:  everything within radius of a point `ahead` meters along the facing (0 is round the attacker).
 * - wave:   a wide band flying forward, cutting each creature once (the katana's crescent).
 * - pierce: the same machinery, narrow and very fast (the bow's charged shot).
 * - beam:   an instant line from the attacker along the facing, cut short by walls and the mist.
 * - volley: a fan of homing bolts.
 */
export type HeavyKind = 'burst' | 'wave' | 'pierce' | 'beam' | 'volley';

/** When the attacker's own screen gets dithered impact frames for this heavy's hit. Everyone else gets a hit-stop at most. */
export type HeavyImpact = 'always' | 'charged' | 'never';

interface HeavyBase {
  id: HeavyIdValue;
  /** Its name in the controls list, the lab and the README. Original names only. */
  name: string;
  kind: HeavyKind;
  /**
   * Seconds at Speed 10 from the press to the hold point. From there, holding the button charges it (up to
   * chargeSeconds) and letting go releases it. A tap releases at once. Speed shortens windup, release and recover
   * the way it shortens attackSeconds; it never changes chargeSeconds.
   */
  windupSeconds: number;
  /** Most seconds of charging at the hold point. A full charge is chargeSeconds of holding. */
  chargeSeconds: number;
  /** Seconds from leaving the hold point to the hit moment. */
  releaseSeconds: number;
  /** Seconds from the hit moment to the end, open to hits. */
  recoverSeconds: number;
  /** Both are spent at the press, and both must be there to start it. */
  staminaCost: number;
  magicCost: number;
  /** Walking speed multiplier through the whole heavy (no running). */
  moveMultiplier: number;
  /** Damage as a multiple of attackDamage(weapon, stats), uncharged and fully charged (for a volley: per bolt). */
  damage: number;
  chargedDamage: number;
  /** Stagger (and the boss's stance) as a multiple of staggerPower(weapon, stats), uncharged and fully charged. */
  stagger: number;
  chargedStagger: number;
  impact: HeavyImpact;
}

/** A blast round a point ahead along the facing: the hammer's slam (ahead 2.2), the quarterstaff's spin (ahead 0). */
export interface BurstHeavy extends HeavyBase {
  kind: 'burst';
  /** Meters along the facing from the attacker's centre to the blast's centre. */
  ahead: number;
  radius: number;
  chargedRadius: number;
  maxTargets: number;
  chargedMaxTargets: number;
}

/** A band flying forward: wide for the katana's wave, narrow for the bow's piercing shot. */
export interface SweepHeavy extends HeavyBase {
  kind: 'wave' | 'pierce';
  /** Meters per second. */
  speed: number;
  /** Meters it flies before it fades. */
  range: number;
  chargedRange: number;
  /** Full width of the band, tip to tip. */
  width: number;
  chargedWidth: number;
  /** Creatures it can cut before it's spent. Each is cut once. */
  maxTargets: number;
  chargedMaxTargets: number;
}

/** An instant line straight ahead from the attacker's centre, stopped by the first wall or the standing mist. */
export interface BeamHeavy extends HeavyBase {
  kind: 'beam';
  length: number;
  chargedLength: number;
  /** Full width of the line. */
  width: number;
  chargedWidth: number;
  maxTargets: number;
  chargedMaxTargets: number;
}

/** A fan of homing bolts, fanned spreadDegrees apart round the facing. Each one is shot's projectile. */
export interface VolleyHeavy extends HeavyBase {
  kind: 'volley';
  bolts: number;
  chargedBolts: number;
  spreadDegrees: number;
  /** One bolt. maxTargets 1, with homing. */
  shot: ProjectileShape;
}

export type HeavyAttack = BurstHeavy | SweepHeavy | BeamHeavy | VolleyHeavy;

/** The six heavies, by HeavyId. The weapons below point at these. */
export const HEAVIES: readonly HeavyAttack[] = [
  {
    id: HeavyId.Bitquake, name: 'Bitquake', kind: 'burst',
    windupSeconds: 0.55, chargeSeconds: 1, releaseSeconds: 0.22, recoverSeconds: 0.8,
    staminaCost: 34, magicCost: 12, moveMultiplier: 0.15,
    damage: 1.6, chargedDamage: 2.3, stagger: 1.8, chargedStagger: 2.6, impact: 'charged',
    ahead: 2.2, radius: 3.4, chargedRadius: 4.4, maxTargets: 6, chargedMaxTargets: 8,
  },
  {
    id: HeavyId.CrescentBit, name: 'Crescent Bit', kind: 'wave',
    windupSeconds: 0.4, chargeSeconds: 0.7, releaseSeconds: 0.12, recoverSeconds: 0.5,
    staminaCost: 20, magicCost: 22, moveMultiplier: 0.2,
    damage: 2, chargedDamage: 2.8, stagger: 4, chargedStagger: 5.5, impact: 'always',
    speed: 26, range: 14, chargedRange: 16, width: 4.5, chargedWidth: 6, maxTargets: 10, chargedMaxTargets: 12,
  },
  {
    id: HeavyId.PiercingBit, name: 'Piercing Bit', kind: 'pierce',
    windupSeconds: 0.5, chargeSeconds: 1, releaseSeconds: 0.08, recoverSeconds: 0.45,
    staminaCost: 16, magicCost: 16, moveMultiplier: 0.35,
    damage: 1.8, chargedDamage: 2.7, stagger: 4, chargedStagger: 7, impact: 'charged',
    speed: 55, range: 48, chargedRange: 48, width: 1, chargedWidth: 1.5, maxTargets: 4, chargedMaxTargets: 6,
  },
  {
    id: HeavyId.BinaryLance, name: 'Binary Lance', kind: 'beam',
    windupSeconds: 0.6, chargeSeconds: 1, releaseSeconds: 0.15, recoverSeconds: 0.75,
    staminaCost: 12, magicCost: 45, moveMultiplier: 0.15,
    damage: 1.25, chargedDamage: 1.9, stagger: 1.6, chargedStagger: 2.4, impact: 'never',
    length: 18, chargedLength: 24, width: 2.2, chargedWidth: 3, maxTargets: 8, chargedMaxTargets: 10,
  },
  {
    id: HeavyId.BitSwarm, name: 'Bit Swarm', kind: 'volley',
    windupSeconds: 0.35, chargeSeconds: 0.8, releaseSeconds: 0.1, recoverSeconds: 0.4,
    staminaCost: 10, magicCost: 26, moveMultiplier: 0.4,
    damage: 0.85, chargedDamage: 1.1, stagger: 1.2, chargedStagger: 1.6, impact: 'never',
    bolts: 5, chargedBolts: 7, spreadDegrees: 14,
    shot: { speed: 22, range: 30, splash: 0, maxTargets: 1, homing: { turnDegreesPerSecond: 150, coneDegrees: 100, acquireRange: 26 } },
  },
  {
    id: HeavyId.CipherWhirl, name: 'Cipher Whirl', kind: 'burst',
    windupSeconds: 0.4, chargeSeconds: 0.8, releaseSeconds: 0.18, recoverSeconds: 0.55,
    staminaCost: 16, magicCost: 28, moveMultiplier: 0.2,
    damage: 1.5, chargedDamage: 2.2, stagger: 1.8, chargedStagger: 2.6, impact: 'never',
    ahead: 0, radius: 3.8, chargedRadius: 5, maxTargets: 6, chargedMaxTargets: 9,
  },
];

/** A heavy by its wire id, or undefined for an id this code doesn't know. */
export function heavyById(id: number): HeavyAttack | undefined {
  return Number.isInteger(id) ? HEAVIES[id] : undefined;
}

/** How much of a full charge `charge` seconds is, 0 to 1. */
export function chargeShare(heavy: HeavyAttack, charge: number): number {
  if (!(heavy.chargeSeconds > 0) || !Number.isFinite(charge)) return 0;
  return Math.max(0, Math.min(1, charge / heavy.chargeSeconds));
}

/** True for a fully charged heavy. A little slack, since the charge is a sum of fixed steps. */
export function isFullCharge(share: number): boolean {
  return share >= 0.999;
}

/** A number that grows with the charge: the uncharged value at 0, the charged one at 1. */
export function charged(uncharged: number, full: number, share: number): number {
  const t = Math.max(0, Math.min(1, Number.isFinite(share) ? share : 0));
  return uncharged + (full - uncharged) * t;
}

/** A count that grows with the charge, rounded to a whole number. */
export function chargedCount(uncharged: number, full: number, share: number): number {
  return Math.round(charged(uncharged, full, share));
}

/** One target's damage from a heavy, given the player's attackDamage() and the charge share. At least 1. */
export function heavyDamage(heavy: HeavyAttack, baseDamage: number, share: number): number {
  return Math.max(1, Math.round(baseDamage * charged(heavy.damage, heavy.chargedDamage, share)));
}

/** A heavy's stagger power (and stance on the boss), given the player's staggerPower() and the charge share. */
export function heavyStagger(heavy: HeavyAttack, basePower: number, share: number): number {
  return basePower * charged(heavy.stagger, heavy.chargedStagger, share);
}

/**
 * Where a heavy's hold point and hit moment sit as shares of its uncharged length (windup + release + recover):
 * the animation's hold key goes at hold and its impact key at hit, the way an attack's impact key sits at hitAt.
 * Speed scales all three parts alike, so these shares never change with it.
 */
export function heavyShares(heavy: HeavyAttack): { hold: number; hit: number } {
  const total = heavy.windupSeconds + heavy.releaseSeconds + heavy.recoverSeconds;
  return { hold: heavy.windupSeconds / total, hit: (heavy.windupSeconds + heavy.releaseSeconds) / total };
}

/** True when the attacker's own hit with this heavy gets dithered impact frames. */
export function heavyHasImpactFrames(heavy: HeavyAttack, share: number): boolean {
  return heavy.impact === 'always' || (heavy.impact === 'charged' && isFullCharge(share));
}

/**
 * Every weapon in the game, by class. Order matches the weapon setups in client/src/game/armory.ts, selected by
 * appearance.variant. Only the first WEAPON_CHOICES[classId] of each list can be held (shared/classes.ts): the
 * rest are kept for the labs and old tests, and weaponFor() never returns them.
 */
export const WEAPONS: Record<ClassId, readonly WeaponStats[]> = {
  juggernaut: [
    { label: 'War hammer', style: 'heavy', governing: 'strength', damage: 46, attackSeconds: 1.25, hitAt: 0.5, cost: 30, usesMagic: false, stagger: 60, attackMoveMultiplier: 0.2, melee: { reach: 2.8, arcDegrees: 110, maxTargets: 4 }, heavy: HEAVIES[HeavyId.Bitquake] },
    { label: 'Double axe', style: 'heavy', governing: 'strength', damage: 40, attackSeconds: 1.1, hitAt: 0.5, cost: 24, usesMagic: false, stagger: 40, attackMoveMultiplier: 0.2, melee: { reach: 3, arcDegrees: 140, maxTargets: 5 } },
    { label: 'Mace and shield', style: 'heavy', governing: 'strength', damage: 28, attackSeconds: 0.8, hitAt: 0.42, cost: 16, usesMagic: false, stagger: 34, attackMoveMultiplier: 0.3, melee: { reach: 2.3, arcDegrees: 100, maxTargets: 3 }, criticalTravel: 2.3 },
  ],
  duelist: [
    { label: 'Katana', style: 'blade', governing: 'dexterity', damage: 20, attackSeconds: 0.6, hitAt: 0.46, cost: 10, usesMagic: false, stagger: 12, attackMoveMultiplier: 0.3, melee: { reach: 2.6, arcDegrees: 90, maxTargets: 2 }, criticalTravel: 9, heavy: HEAVIES[HeavyId.CrescentBit] },
    { label: 'Longsword', style: 'blade', governing: 'dexterity', damage: 24, attackSeconds: 0.68, hitAt: 0.42, cost: 12, usesMagic: false, stagger: 16, attackMoveMultiplier: 0.3, melee: { reach: 2.6, arcDegrees: 100, maxTargets: 3 }, criticalTravel: 1.9 },
    { label: 'Zweihander', style: 'heavy', governing: 'dexterity', damage: 42, attackSeconds: 1.15, hitAt: 0.5, cost: 24, usesMagic: false, stagger: 48, attackMoveMultiplier: 0.2, melee: { reach: 3.2, arcDegrees: 120, maxTargets: 4 }, criticalTravel: 1.85 },
  ],
  arcanist: [
    { label: 'Magic staff', style: 'magic', governing: 'arcane', damage: 58, attackSeconds: 1.5, hitAt: 0.5, cost: 30, usesMagic: true, stagger: 45, attackMoveMultiplier: 0.25, meteor: { delaySeconds: 1.1, castRange: 22, coneDegrees: 80, aheadDistance: 11, radius: 6.5, maxTargets: 8 }, heavy: HEAVIES[HeavyId.BinaryLance] },
    { label: 'Wand and tome', style: 'magic', governing: 'arcane', damage: 17, attackSeconds: 0.55, hitAt: 0.5, cost: 7, usesMagic: true, stagger: 6, attackMoveMultiplier: 0.5, projectile: { speed: 24, range: 28, splash: 0, maxTargets: 1, homing: { turnDegreesPerSecond: 170, coneDegrees: 70, acquireRange: 24 } }, heavy: HEAVIES[HeavyId.BitSwarm] },
    { label: 'Quarterstaff', style: 'magic', governing: 'arcane', damage: 26, attackSeconds: 0.8, hitAt: 0.5, cost: 11, usesMagic: true, stagger: 24, attackMoveMultiplier: 0.3, melee: { reach: 3, arcDegrees: 120, maxTargets: 3 }, crescent: { speed: 15, range: 13, splash: 0, maxTargets: 5, width: 5, damageShare: 0.6, staggerShare: 0.35 }, heavy: HEAVIES[HeavyId.CipherWhirl] },
  ],
  ranger: [
    { label: 'Longbow', style: 'arrow', governing: 'dexterity', damage: 34, attackSeconds: 1.05, hitAt: 0.58, cost: 12, usesMagic: false, stagger: 10, attackMoveMultiplier: 0.45, projectile: { speed: 34, range: 38, splash: 0, maxTargets: 1 }, heavy: HEAVIES[HeavyId.PiercingBit] },
    { label: 'Shortbow', style: 'arrow', governing: 'dexterity', damage: 20, attackSeconds: 0.68, hitAt: 0.58, cost: 8, usesMagic: false, stagger: 6, attackMoveMultiplier: 0.6, projectile: { speed: 30, range: 28, splash: 0, maxTargets: 1 } },
    { label: 'Spear', style: 'thrust', governing: 'dexterity', damage: 26, attackSeconds: 0.8, hitAt: 0.48, cost: 12, usesMagic: false, stagger: 18, attackMoveMultiplier: 0.3, melee: { reach: 3.8, arcDegrees: 45, maxTargets: 3 }, criticalTravel: 2.5 },
  ],
};

/** The weapon a character really holds: a variant its class doesn't offer (an old save's) gets the class's first. */
export function weaponFor(classId: ClassId, variant: number): WeaponStats {
  const list = WEAPONS[classId] ?? WEAPONS.duelist;
  return list[clampVariant(classId, variant)] ?? list[0];
}

/** The heavy attack of the weapon this character holds, or null if it somehow has none. */
export function heavyFor(classId: ClassId, variant: number): HeavyAttack | null {
  return weaponFor(classId, variant).heavy ?? null;
}

/** Extra reach on melee hits, to make up for network delay. */
export const MELEE_TOLERANCE = 0.5;
const DAMAGE_PER_STAT_POINT = 0.015;
const MIN_STAT_BONUS = 0.7;

export function attackDamage(weapon: WeaponStats, stats: Stats): number {
  const bonus = Math.max(MIN_STAT_BONUS, 1 + (stats[weapon.governing] - 10) * DAMAGE_PER_STAT_POINT);
  return Math.max(1, Math.round(weapon.damage * bonus));
}

export function staggerPower(weapon: WeaponStats, stats: Stats): number {
  return weapon.stagger * (1 + 0.01 * (stats.strength - 10));
}

/** True when a target at this offset is inside the swing. Deliberately uses only sqrt and atan2-free maths. */
export function inMeleeArc(
  dx: number,
  dz: number,
  yaw: number,
  melee: MeleeShape,
  targetRadius: number,
): boolean {
  const reach = melee.reach + targetRadius + MELEE_TOLERANCE;
  const distanceSquared = dx * dx + dz * dz;
  if (distanceSquared > reach * reach) return false;
  // Something standing right on top of the player always counts.
  if (distanceSquared < 0.25) return true;
  const distance = Math.sqrt(distanceSquared);
  const facing = (dx * Math.sin(yaw) + dz * Math.cos(yaw)) / distance;
  return facing >= Math.cos((melee.arcDegrees * Math.PI) / 360);
}

/**
 * Turns a direction toward an offset by at most maxTurn radians. The server and the browser both
 * use this, so a bolt curves the same on screen as it does in the real simulation.
 */
export function steerToward(
  dirX: number,
  dirZ: number,
  toX: number,
  toZ: number,
  maxTurn: number,
  out: { x: number; z: number },
): void {
  const wanted = Math.atan2(dirX * toZ - dirZ * toX, dirX * toX + dirZ * toZ);
  const turn = Math.max(-maxTurn, Math.min(maxTurn, wanted));
  const cos = Math.cos(turn);
  const sin = Math.sin(turn);
  out.x = dirX * cos - dirZ * sin;
  out.z = dirX * sin + dirZ * cos;
}

/* Binary Dust and levels. */

export function upgradeCost(level: number): number {
  const steps = level - 1;
  return Math.round(12 + 6 * steps + 0.6 * steps * steps);
}

/* Chests give one account one reward each. */
export const CHEST_REWARD_DUST = 40;
export const INTERACT_RANGE = 3;

/** How long the "you died" state lasts before respawning. */
export const RESPAWN_SECONDS = 5;
