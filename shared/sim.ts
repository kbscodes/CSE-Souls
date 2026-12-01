/**
 * Player movement rules. The server runs this to decide what really happens, and the browser
 * runs the same code to predict the result right away, so movement feels instant while the
 * server stays in charge. It must stay deterministic: same state and input, same result.
 */
import { ARENA_FIGHT, ARENA_FOG, FOG_REACH_SECONDS, FOG_WALK_SECONDS, FOG_WALK_SPEED, FOG_WALK_YAW, pushOutOfFog } from './arena.js';
import type { Stats } from './classes.js';
import { collide } from './collision.js';
import { CRITICAL_IMPACT_TIME, type HeavyAttack, type WeaponStats } from './combat.js';
import { FOG_GATE } from './layout.js';

export const TICK_RATE = 30;
export const TICK_DT = 1 / TICK_RATE;
export const SNAPSHOT_EVERY_TICKS = 2;
/** Players are circles this wide for collision with the world. */
export const PLAYER_RADIUS = 0.45;

const RUN_MULTIPLIER = 1.75;
const DODGE_SPEED = 9;
export const DODGE_SECONDS = 0.5;
/** Seconds of a roll, from its start, in which nothing hurts. The last 0.1 s of the roll is open. */
export const DODGE_INVULNERABLE_SECONDS = 0.4;
const DODGE_COST = 20;
/** How long a drink lasts. The health arrives part way through, so a hit before then loses it. */
export const DRINK_SECONDS = 1.4;
const DRINK_HEAL_AT = 0.55;
/** The value of drinkTime at the moment the health arrives. */
export const DRINK_HEAL_TIME = DRINK_SECONDS * (1 - DRINK_HEAL_AT);
const POTION_HEAL_SHARE = 0.45;
/** A jump is only a timer and a picture: nothing in the rules knows about height. */
export const JUMP_SECONDS = 0.7;
const JUMP_COST = 15;
const JUMP_HEIGHT = 0.85;
export const STAGGER_SECONDS = 0.35;
const KNOCKBACK_SPEED = 5;
/** A critical's forward travel is applied in steps this long, each one pushed out of whatever it hits. */
const CRITICAL_TRAVEL_STEP = 0.4;
export const STARTING_POTIONS = 3;
export const MAX_POTIONS = 5;
const DEFAULT_ATTACK = { attackSeconds: 0.75, hitAt: 0.5, attackCost: 14, usesMagic: false, attackMoveMultiplier: 0.2 };
/** Sprinting only costs this while in a boss fight (SimState.arena has ARENA_FIGHT). Everywhere else it is free. */
const RUN_COST_PER_SECOND = 12;
const REGEN_PER_SECOND = 22;
const REGEN_DELAY_SECONDS = 0.7;
const DRINK_MOVE_MULTIPLIER = 0.4;
/**
 * Meters per second a gravity well drags a player toward its centre (pullX, pullZ), on top of their own movement.
 * Faster than walking (3) and slower than running (5.25), so running away is how to escape it.
 */
export const PULL_SPEED = 3.6;

/**
 * SimState.heavy. A heavy attack runs on attackTime like a light one, so everything that is busy during an attack
 * (and everything that cuts one short, such as a stagger setting attackTime to 0) works for heavies too.
 * - HEAVY_NONE: no attack, or a light one.
 * - HEAVY_CHARGING: a heavy that may still charge: at its hold point (attackTime <= Derived.heavyHoldAt) it stops
 *   counting down while SimInput.heavyHold is set, adding to SimState.charge, up to Derived.heavyChargeSeconds.
 * - HEAVY_RELEASED: past its hold point; it counts down to its hit moment (Derived.heavyHitAt) and its end.
 */
export const HEAVY_NONE = 0;
export const HEAVY_CHARGING = 1;
export const HEAVY_RELEASED = 2;
/** attackTime counts down in fixed steps, so the hold point is reached within this of heavyHoldAt. */
const HOLD_EPSILON = 1e-9;

export interface SimInput {
  seq: number;
  /** Desired movement in world space. Length is capped at 1. */
  mx: number;
  mz: number;
  /** Where the character faces. */
  yaw: number;
  run: boolean;
  dodge: boolean;
  attack: boolean;
  /** Drink a healing potion. */
  potion: boolean;
  jump: boolean;
  /**
   * The heavy attack button was pressed this step (an edge, like attack). Optional so plain-movement callers and
   * old tests can leave it out; missing means false.
   */
  heavy?: boolean;
  /** The heavy attack button is held down this step (a level). It charges a heavy waiting at its hold point. */
  heavyHold?: boolean;
}

export interface SimState {
  x: number;
  z: number;
  yaw: number;
  stamina: number;
  regenDelay: number;
  dodgeTime: number;
  dodgeX: number;
  dodgeZ: number;
  attackTime: number;
  /** Counts attacks, so other players can tell two swings in a row apart. */
  attackCount: number;
  moving: number;
  health: number;
  magic: number;
  /** Knocked off balance: can't act, and slides along the knock direction. Set by the server. */
  staggerTime: number;
  knockX: number;
  knockZ: number;
  /** Above 0 while dead. Set and counted down by the server. */
  deadTime: number;
  potions: number;
  drinkTime: number;
  /** Above 0 while in the air. Keeps counting through a stagger or a death, so the body still comes down. */
  jumpTime: number;
  /** The id of the Binary Grace this player is sitting at, or 0. Only the server sits a player down. */
  resting: number;
  /**
   * Above 0 during a critical hit, counting down from CRITICAL_SECONDS. Only the server starts one (it sets this,
   * yaw toward the boss, and clears attackTime, dodgeTime, drinkTime and staggerTime); the browser just receives it.
   * While above 0 the player ignores input, can't be hit, and keeps its yaw. criticalTravel is applied at 0.
   */
  criticalTime: number;
  /**
   * Bits from shared/arena.ts, set only by the server: ARENA_FOG while the fog gate's mist is solid (the boss is
   * alive), ARENA_FIGHT while this player is in the boss fight (sprinting costs stamina only then).
   */
  arena: number;
  /**
   * Above 0 while walking in through the fog gate, counting down from FOG_WALK_SECONDS. Only the server starts it,
   * after putting the player on the start line (shared/arena.ts fogWalkStart). While above 0 the player ignores
   * input, can't be hit, and walks along the gate's inward normal after a short reach.
   */
  fogTime: number;
  /** Above 0 while a gravity well drags this player toward pullX, pullZ at PULL_SPEED. Only the server starts it. */
  pullTime: number;
  pullX: number;
  pullZ: number;
  /** HEAVY_NONE, HEAVY_CHARGING or HEAVY_RELEASED: whether the attack under way (attackTime > 0) is a heavy. */
  heavy: number;
  /** Seconds a heavy has charged at its hold point, 0 to Derived.heavyChargeSeconds. 0 again when it ends. */
  charge: number;
}

export interface Derived {
  moveSpeed: number;
  maxStamina: number;
  maxHealth: number;
  maxMagic: number;
  staminaRegen: number;
  magicRegen: number;
  /** Seconds of a dodge, counted from its start, that can't be hit. */
  dodgeInvulnerable: number;
  attackSeconds: number;
  /** Share of the attack when the hit lands. */
  hitAt: number;
  attackCost: number;
  usesMagic: boolean;
  attackMoveMultiplier: number;
  /** Meters moved forward when a critical ends (WeaponStats.criticalTravel). */
  criticalTravel: number;
  /** The weapon's heavy attack, or null where attacks don't matter. Its numbers are below, after Speed. */
  heavy: HeavyAttack | null;
  /** Seconds of a whole heavy with no charge. 0 means this weapon has no heavy, and the button does nothing. */
  heavySeconds: number;
  /** attackTime's value at the hold point (release + recover). From here, holding the button charges. */
  heavyHoldAt: number;
  /** attackTime's value at the heavy's hit moment (recover). */
  heavyHitAt: number;
  /** Most seconds of charge. Not changed by Speed. */
  heavyChargeSeconds: number;
  heavyStaminaCost: number;
  heavyMagicCost: number;
  heavyMoveMultiplier: number;
}

/** weapon is left out only where attacks don't matter, like tests of plain movement. */
export function deriveStats(stats: Stats, weapon?: WeaponStats): Derived {
  const quickness = 1 + 0.01 * (stats.speed - 10);
  const heavy = weapon?.heavy ?? null;
  const release = heavy ? heavy.releaseSeconds / quickness : 0;
  const recover = heavy ? heavy.recoverSeconds / quickness : 0;
  return {
    moveSpeed: 3 + (stats.speed - 10) * 0.07,
    maxStamina: 70 + stats.stamina * 3,
    maxHealth: 60 + stats.health * 6,
    maxMagic: 40 + stats.arcane * 4,
    staminaRegen: REGEN_PER_SECOND + 0.3 * (stats.stamina - 10),
    magicRegen: 3 + 0.2 * stats.arcane,
    // Like a souls game's roll: safe from the first frame for about 13 animation frames at 30 fps, the same for
    // every build, then a short open tail as the roll ends. Stats change nothing here.
    dodgeInvulnerable: DODGE_INVULNERABLE_SECONDS,
    attackSeconds: (weapon?.attackSeconds ?? DEFAULT_ATTACK.attackSeconds) / quickness,
    hitAt: weapon?.hitAt ?? DEFAULT_ATTACK.hitAt,
    attackCost: weapon?.cost ?? DEFAULT_ATTACK.attackCost,
    usesMagic: weapon?.usesMagic ?? DEFAULT_ATTACK.usesMagic,
    attackMoveMultiplier: weapon?.attackMoveMultiplier ?? DEFAULT_ATTACK.attackMoveMultiplier,
    criticalTravel: weapon?.criticalTravel ?? 0,
    heavy,
    heavySeconds: heavy ? heavy.windupSeconds / quickness + release + recover : 0,
    heavyHoldAt: release + recover,
    heavyHitAt: recover,
    heavyChargeSeconds: heavy ? heavy.chargeSeconds : 0,
    heavyStaminaCost: heavy ? heavy.staminaCost : 0,
    heavyMagicCost: heavy ? heavy.magicCost : 0,
    heavyMoveMultiplier: heavy ? heavy.moveMultiplier : DEFAULT_ATTACK.attackMoveMultiplier,
  };
}

export function createState(x: number, z: number, derived: Derived): SimState {
  return {
    x,
    z,
    yaw: 0,
    stamina: derived.maxStamina,
    regenDelay: 0,
    dodgeTime: 0,
    dodgeX: 0,
    dodgeZ: 1,
    attackTime: 0,
    attackCount: 0,
    moving: 0,
    health: derived.maxHealth,
    magic: derived.maxMagic,
    staggerTime: 0,
    knockX: 0,
    knockZ: 0,
    deadTime: 0,
    potions: STARTING_POTIONS,
    drinkTime: 0,
    jumpTime: 0,
    resting: 0,
    criticalTime: 0,
    arena: 0,
    fogTime: 0,
    pullTime: 0,
    pullX: 0,
    pullZ: 0,
    heavy: HEAVY_NONE,
    charge: 0,
  };
}

/** Slides the body out of walls, and out of the fog gate's mist while that is solid. */
function settle(state: SimState): void {
  collide(state, PLAYER_RADIUS);
  if ((state.arena & ARENA_FOG) !== 0 && pushOutOfFog(state, PLAYER_RADIUS)) collide(state, PLAYER_RADIUS);
}

/** A gravity well's drag toward pullX, pullZ, added to whatever the player does this step. */
function applyPull(state: SimState, dt: number): void {
  if (state.pullTime <= 0) return;
  const seconds = Math.min(dt, state.pullTime);
  state.pullTime = Math.max(0, state.pullTime - dt);
  const dx = state.pullX - state.x;
  const dz = state.pullZ - state.z;
  const distance = Math.sqrt(dx * dx + dz * dz);
  if (distance < 1e-3) return;
  const step = Math.min(distance, PULL_SPEED * seconds);
  state.x += (dx / distance) * step;
  state.z += (dz / distance) * step;
}

/**
 * A heavy waiting at its hold point charges while its button is held, instead of counting down; anything else
 * releases it. Returns the seconds attackTime should count down this step.
 */
function holdHeavy(state: SimState, input: SimInput, derived: Derived, dt: number): number {
  if (state.attackTime <= 0 || state.heavy !== HEAVY_CHARGING || state.attackTime > derived.heavyHoldAt + HOLD_EPSILON) return dt;
  const room = derived.heavyChargeSeconds - state.charge;
  if (input.heavyHold === true && room > HOLD_EPSILON) {
    const added = Math.min(dt, room);
    state.charge += added;
    return dt - added;
  }
  state.heavy = HEAVY_RELEASED;
  return dt;
}

export function stepPlayer(state: SimState, input: SimInput, derived: Derived, dt: number = TICK_DT): void {
  state.dodgeTime = Math.max(0, state.dodgeTime - dt);
  state.attackTime = Math.max(0, state.attackTime - holdHeavy(state, input, derived, dt));
  // A heavy is over when its timer is, however it ended (finished, or cut short by the server).
  if (state.attackTime <= 0 && state.heavy !== HEAVY_NONE) {
    state.heavy = HEAVY_NONE;
    state.charge = 0;
  }
  state.regenDelay = Math.max(0, state.regenDelay - dt);
  const drinkBefore = state.drinkTime;
  state.drinkTime = Math.max(0, state.drinkTime - dt);
  state.jumpTime = Math.max(0, state.jumpTime - dt);
  state.magic = Math.min(derived.maxMagic, state.magic + derived.magicRegen * dt);

  // Dead players stay put, and the server decides when they come back.
  if (state.deadTime > 0) {
    state.moving = 0;
    state.drinkTime = 0;
    state.pullTime = 0;
    return;
  }

  // A critical plays out on its own. Its forward travel lands in one go at the end, where the animation
  // drops its root offset, so prediction and the server move the player on the same step.
  if (state.criticalTime > 0) {
    state.criticalTime = Math.max(0, state.criticalTime - dt);
    state.moving = 0;
    state.pullTime = 0;
    if (state.criticalTime === 0 && derived.criticalTravel > 0) {
      // In short steps, so a long dash stops at a tree or rock instead of jumping through it.
      const steps = Math.ceil(derived.criticalTravel / CRITICAL_TRAVEL_STEP);
      const stepX = (Math.sin(state.yaw) * derived.criticalTravel) / steps;
      const stepZ = (Math.cos(state.yaw) * derived.criticalTravel) / steps;
      for (let i = 0; i < steps; i++) {
        state.x += stepX;
        state.z += stepZ;
        settle(state);
      }
    }
    return;
  }

  // Walking in through the fog gate plays out on its own, like the walk into a boss's mist in a souls game: a hand
  // reaches into the mist, then the body follows. It moves along the gate's normal, so no sine or cosine is needed.
  if (state.fogTime > 0) {
    const before = state.fogTime;
    state.fogTime = Math.max(0, state.fogTime - dt);
    const walkFrom = FOG_WALK_SECONDS - FOG_REACH_SECONDS;
    const walked = Math.min(before, walkFrom) - Math.min(state.fogTime, walkFrom);
    if (walked > 0) {
      state.x -= FOG_GATE.nx * FOG_WALK_SPEED * walked;
      state.z -= FOG_GATE.nz * FOG_WALK_SPEED * walked;
    }
    state.yaw = FOG_WALK_YAW;
    state.moving = walked > 0 ? 1 : 0;
    state.pullTime = 0;
    // Only the walls: the mist is what it's walking through.
    collide(state, PLAYER_RADIUS);
    return;
  }

  // Knocked off balance: no control until it passes.
  if (state.staggerTime > 0) {
    state.staggerTime = Math.max(0, state.staggerTime - dt);
    // The drink is spilled, along with any health that hadn't arrived yet.
    state.drinkTime = 0;
    state.x += state.knockX * KNOCKBACK_SPEED * dt;
    state.z += state.knockZ * KNOCKBACK_SPEED * dt;
    applyPull(state, dt);
    state.moving = 0;
    settle(state);
    return;
  }

  const length = Math.hypot(input.mx, input.mz);
  const scale = length > 1 ? 1 / length : 1;
  const mx = input.mx * scale;
  const mz = input.mz * scale;
  const wantsToMove = length > 0.01;

  // Sitting holds still until the player does anything at all, which stands them up in the same step.
  if (state.resting > 0) {
    if (!wantsToMove && !input.dodge && !input.attack && !input.heavy && !input.potion && !input.jump) {
      state.moving = 0;
      return;
    }
    state.resting = 0;
  }

  if (drinkBefore > DRINK_HEAL_TIME && state.drinkTime <= DRINK_HEAL_TIME) {
    state.health = Math.min(derived.maxHealth, state.health + derived.maxHealth * POTION_HEAL_SHARE);
  }

  const isBusy = state.dodgeTime > 0 || state.attackTime > 0 || state.drinkTime > 0 || state.jumpTime > 0;
  const attackPool = derived.usesMagic ? state.magic : state.stamina;
  if (input.dodge && !isBusy && state.stamina >= DODGE_COST) {
    state.stamina -= DODGE_COST;
    state.regenDelay = REGEN_DELAY_SECONDS;
    state.dodgeTime = DODGE_SECONDS;
    if (wantsToMove) {
      const inverse = 1 / (length * scale);
      state.dodgeX = mx * inverse;
      state.dodgeZ = mz * inverse;
    } else {
      // No direction held: roll backward from where the character is facing.
      state.dodgeX = -Math.sin(state.yaw);
      state.dodgeZ = -Math.cos(state.yaw);
    }
  } else if (input.attack && !isBusy && attackPool >= derived.attackCost) {
    if (derived.usesMagic) {
      state.magic -= derived.attackCost;
    } else {
      state.stamina -= derived.attackCost;
      state.regenDelay = REGEN_DELAY_SECONDS;
    }
    state.attackTime = derived.attackSeconds;
    state.attackCount = (state.attackCount + 1) % 1024;
    state.heavy = HEAVY_NONE;
    state.charge = 0;
  } else if (
    input.heavy === true &&
    !isBusy &&
    derived.heavySeconds > 0 &&
    state.stamina >= derived.heavyStaminaCost &&
    state.magic >= derived.heavyMagicCost
  ) {
    // A heavy costs both: stamina for the body, magic for the binary light it calls up.
    state.stamina -= derived.heavyStaminaCost;
    state.magic -= derived.heavyMagicCost;
    state.regenDelay = REGEN_DELAY_SECONDS;
    state.attackTime = derived.heavySeconds;
    state.attackCount = (state.attackCount + 1) % 1024;
    state.heavy = HEAVY_CHARGING;
    state.charge = 0;
  } else if (input.potion && !isBusy && state.potions > 0 && state.health < derived.maxHealth) {
    state.potions -= 1;
    state.drinkTime = DRINK_SECONDS;
  } else if (input.jump && !isBusy && state.stamina >= JUMP_COST) {
    state.stamina -= JUMP_COST;
    state.regenDelay = REGEN_DELAY_SECONDS;
    state.jumpTime = JUMP_SECONDS;
  }

  let moved = 0;
  if (state.dodgeTime > 0) {
    state.x += state.dodgeX * DODGE_SPEED * dt;
    state.z += state.dodgeZ * DODGE_SPEED * dt;
    state.yaw = Math.atan2(state.dodgeX, state.dodgeZ);
  } else {
    const busy = state.attackTime > 0 || state.drinkTime > 0;
    // Out of a boss fight sprinting is free and never runs dry. In one it costs stamina as usual.
    const freeSprint = (state.arena & ARENA_FIGHT) === 0;
    const running = input.run && wantsToMove && !busy && (freeSprint || state.stamina > 0);
    let speed = derived.moveSpeed;
    if (running) speed *= RUN_MULTIPLIER;
    if (state.attackTime > 0) speed *= state.heavy !== HEAVY_NONE ? derived.heavyMoveMultiplier : derived.attackMoveMultiplier;
    else if (state.drinkTime > 0) speed *= DRINK_MOVE_MULTIPLIER;
    state.x += mx * speed * dt;
    state.z += mz * speed * dt;
    moved = wantsToMove ? (running ? 2 : 1) : 0;

    if (running && !freeSprint) {
      state.stamina = Math.max(0, state.stamina - RUN_COST_PER_SECOND * dt);
      state.regenDelay = REGEN_DELAY_SECONDS;
    } else if (state.regenDelay <= 0) {
      state.stamina = Math.min(derived.maxStamina, state.stamina + derived.staminaRegen * dt);
    }
    if (Number.isFinite(input.yaw)) state.yaw = input.yaw;
  }
  applyPull(state, dt);
  state.moving = moved;

  settle(state);
}

/** True for the step in which a critical reaches its impact. before is criticalTime before the step. */
export function criticalImpactThisStep(before: number, after: number): boolean {
  return before > CRITICAL_IMPACT_TIME && after <= CRITICAL_IMPACT_TIME;
}

/**
 * True for the step in which a LIGHT attack reaches its hit moment. before is attackTime before the step. A heavy
 * also runs on attackTime and passes this moment too, so new code must use attackMomentThisStep instead.
 */
export function attackHitThisStep(before: number, after: number, derived: Derived): boolean {
  const moment = derived.attackSeconds * (1 - derived.hitAt);
  return before > moment && after <= moment;
}

/** True for the step in which a heavy reaches its hit moment. before is attackTime before the step. */
export function heavyHitThisStep(before: number, after: number, derived: Derived): boolean {
  const moment = derived.heavyHitAt;
  return derived.heavySeconds > 0 && before > moment && after <= moment;
}

/**
 * Which hit moment this step reached, if any: call it right after stepPlayer with attackTime and heavy as they
 * were before the step. 'light' fires the weapon's ordinary attack, 'heavy' its heavy attack (charge share from
 * state.charge, which is still set at the hit moment).
 */
export function attackMomentThisStep(
  attackBefore: number,
  heavyBefore: number,
  state: SimState,
  derived: Derived,
): 'light' | 'heavy' | null {
  if (heavyBefore !== HEAVY_NONE || state.heavy !== HEAVY_NONE) {
    return heavyHitThisStep(attackBefore, state.attackTime, derived) ? 'heavy' : null;
  }
  return attackHitThisStep(attackBefore, state.attackTime, derived) ? 'light' : null;
}

/** True while an attack (light or heavy) is still before its hit moment, when the swing can still be turned. */
export function isWindingUp(state: Pick<SimState, 'attackTime' | 'heavy'>, derived: Derived): boolean {
  if (state.attackTime <= 0) return false;
  if (state.heavy !== HEAVY_NONE) return state.attackTime > derived.heavyHitAt;
  return state.attackTime > derived.attackSeconds * (1 - derived.hitAt);
}

/** The four parts of a heavy, for drawing it. 'hold' is the time at the hold point, however long it lasts. */
export type HeavyStage = 'windup' | 'hold' | 'release' | 'recover';

export interface HeavyProgress {
  stage: HeavyStage;
  /** 0 to 1 through that stage. During 'hold' it is the share of a full charge. */
  t: number;
}

/**
 * Where a heavy is, from a state's attackTime, heavy and charge (yours, or another player's from a snapshot), or
 * null when no heavy is under way. Writes into out, so it can run every frame without allocating.
 */
export function heavyProgress(
  attackTime: number,
  heavy: number,
  charge: number,
  derived: Derived,
  out: HeavyProgress,
): HeavyProgress | null {
  if (!(attackTime > 0) || heavy === HEAVY_NONE || !(derived.heavySeconds > 0)) return null;
  const clamp = (value: number) => Math.max(0, Math.min(1, value));
  const { heavySeconds, heavyHoldAt, heavyHitAt, heavyChargeSeconds } = derived;
  if (attackTime > heavyHoldAt + HOLD_EPSILON) {
    out.stage = 'windup';
    out.t = clamp((heavySeconds - attackTime) / Math.max(1e-6, heavySeconds - heavyHoldAt));
  } else if (heavy === HEAVY_CHARGING) {
    out.stage = 'hold';
    out.t = heavyChargeSeconds > 0 ? clamp(charge / heavyChargeSeconds) : 1;
  } else if (attackTime > heavyHitAt) {
    out.stage = 'release';
    out.t = clamp((heavyHoldAt - attackTime) / Math.max(1e-6, heavyHoldAt - heavyHitAt));
  } else {
    out.stage = 'recover';
    out.t = clamp((heavyHitAt - attackTime) / Math.max(1e-6, heavyHitAt));
  }
  return out;
}

/** True during the part of a dodge that can't be hit, through a whole critical, and while walking through the mist. */
export function isInvulnerable(state: SimState, derived: Derived): boolean {
  return (
    state.deadTime > 0 ||
    state.criticalTime > 0 ||
    state.fogTime > 0 ||
    (state.dodgeTime > 0 && state.dodgeTime > DODGE_SECONDS - derived.dodgeInvulnerable)
  );
}

/** How high to draw a player, in meters, from jumpTime. Only for the picture. */
export function jumpHeight(jumpTime: number): number {
  if (jumpTime <= 0) return 0;
  const through = Math.min(1, Math.max(0, 1 - jumpTime / JUMP_SECONDS));
  return JUMP_HEIGHT * 4 * through * (1 - through);
}

export type AnimationId = 'idle' | 'walk' | 'run' | 'dodge' | 'attack' | 'heavy' | 'hit' | 'death' | 'drink' | 'jump' | 'rest' | 'critical';

export function animationFor(
  // criticalTime and heavy are optional so frames that don't carry them still type-check; they just never show those.
  state: Pick<SimState, 'dodgeTime' | 'attackTime' | 'moving' | 'deadTime' | 'staggerTime' | 'drinkTime' | 'jumpTime' | 'resting'> & {
    criticalTime?: number;
    heavy?: number;
  },
): AnimationId {
  if (state.deadTime > 0) return 'death';
  if ((state.criticalTime ?? 0) > 0) return 'critical';
  if (state.staggerTime > 0) return 'hit';
  if (state.resting > 0) return 'rest';
  if (state.dodgeTime > 0) return 'dodge';
  if (state.attackTime > 0) return (state.heavy ?? HEAVY_NONE) !== HEAVY_NONE ? 'heavy' : 'attack';
  if (state.drinkTime > 0) return 'drink';
  if (state.jumpTime > 0) return 'jump';
  if (state.moving === 2) return 'run';
  if (state.moving === 1) return 'walk';
  return 'idle';
}
