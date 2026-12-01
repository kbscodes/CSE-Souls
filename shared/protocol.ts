/** Messages sent over the game's WebSocket. */
import type { Appearance, ClassId, StatKey, Stats } from './classes.js';
import type { SimState } from './sim.js';
import type { PartyAction, PartyUpdate } from './party.js';

export interface PlayerInfo {
  id: number;
  username: string;
  avatarUrl: string | null;
  classId: ClassId;
  appearance: Appearance;
  level: number;
  stats: Stats;
}

/**
 * One player inside a snapshot, as a compact array:
 * id, x, z, yaw, stamina, moving, dodgeTime, attackTime, attackCount, dodgeX, dodgeZ, regenDelay,
 * health, magic, staggerTime, knockX, knockZ, deadTime, potions, drinkTime, jumpTime, resting, criticalTime,
 * arena, fogTime, pullTime, pullX, pullZ, heavy, charge
 * arena to pullZ are the boss arena's (shared/arena.ts): arena is the ARENA_FOG and ARENA_FIGHT bits, fogTime the
 * walk through the fog gate, and pullTime, pullX, pullZ a gravity well's drag. pullX and pullZ are sent as 0 while
 * pullTime is 0, since they mean nothing then. heavy (HEAVY_NONE, HEAVY_CHARGING or HEAVY_RELEASED in shared/sim.ts)
 * and charge (seconds charged) are the heavy attack's: indexes 28 and 29.
 */
export type PlayerSnapshot = [
  id: number,
  x: number,
  z: number,
  yaw: number,
  stamina: number,
  moving: number,
  dodgeTime: number,
  attackTime: number,
  attackCount: number,
  dodgeX: number,
  dodgeZ: number,
  regenDelay: number,
  health: number,
  magic: number,
  staggerTime: number,
  knockX: number,
  knockZ: number,
  deadTime: number,
  potions: number,
  drinkTime: number,
  jumpTime: number,
  resting: number,
  criticalTime: number,
  arena: number,
  fogTime: number,
  pullTime: number,
  pullX: number,
  pullZ: number,
  heavy: number,
  charge: number,
];

function round(value: number): number {
  return Math.round(value * 1000) / 1000;
}

/** Packs a player's state for sending. The one place that knows this order, along with applySnapshot. */
export function packSnapshot(id: number, s: SimState): PlayerSnapshot {
  return [
    id,
    round(s.x),
    round(s.z),
    round(s.yaw),
    round(s.stamina),
    s.moving,
    round(s.dodgeTime),
    round(s.attackTime),
    s.attackCount,
    round(s.dodgeX),
    round(s.dodgeZ),
    round(s.regenDelay),
    round(s.health),
    round(s.magic),
    round(s.staggerTime),
    round(s.knockX),
    round(s.knockZ),
    round(s.deadTime),
    s.potions,
    round(s.drinkTime),
    round(s.jumpTime),
    s.resting,
    round(s.criticalTime),
    s.arena,
    round(s.fogTime),
    round(s.pullTime),
    s.pullTime > 0 ? round(s.pullX) : 0,
    s.pullTime > 0 ? round(s.pullZ) : 0,
    s.heavy,
    round(s.charge),
  ];
}

export function applySnapshot(entry: PlayerSnapshot, state: SimState): void {
  [, state.x, state.z, state.yaw, state.stamina, state.moving, state.dodgeTime, state.attackTime, state.attackCount,
    state.dodgeX, state.dodgeZ, state.regenDelay, state.health, state.magic, state.staggerTime, state.knockX,
    state.knockZ, state.deadTime, state.potions, state.drinkTime, state.jumpTime, state.resting,
    state.criticalTime, state.arena, state.fogTime, state.pullTime, state.pullX, state.pullZ, state.heavy, state.charge] = entry;
  // An entry from a server that doesn't send the heavy fields yet leaves them undefined.
  if (!Number.isFinite(state.heavy)) state.heavy = 0;
  if (!Number.isFinite(state.charge)) state.charge = 0;
}

/** One creature inside a snapshot: id, kind (index into CREATURES), x, z, yaw, state (CreatureState), health percent. */
export type CreatureSnapshot = [number, number, number, number, number, number, number];

/**
 * The boss health bar, sent in each snapshot only to the players in the boss fight (their arena has ARENA_FIGHT)
 * while the boss is alive. Cheaper than a separate message, and it fixes itself if one is lost.
 * creature id, kind (index into CREATURES, for the name), health, max health (it grows with the number of
 * fighters, see bossMaxHealth), stance (0..255 of the stance meter, see packStance), stun seconds left in tenths
 * (0 while standing, see packStunLeft), fighters (players in the fight now), and phase (1, then 2 after the
 * boss's awakening at half health). An older server sent only the first six; treat missing ones as 1.
 * craterX, craterZ (rounded to 0.01) are where its awakening crashed down, sent once it has awakened in this fight,
 * so someone joining later still sees the crater. Left out before that.
 */
export type BossSnapshot = [
  c: number,
  kind: number,
  hp: number,
  max: number,
  stance: number,
  stunLeft: number,
  fighters: number,
  phase: number,
  craterX?: number,
  craterZ?: number,
];

/** Index into WEAPON_STYLES. */
export type StyleIndex = number;

/**
 * Things that just happened, for effects and sound. Sent only to players close enough to see them.
 * The server decides all of these, and nothing in them is trusted by the server.
 */
export type GameEvent =
  /**
   * A player's hit landed on a creature. dmg is the damage dealt, and kill is 1 if that killed it. hv is set when
   * the hit came from a heavy attack (its HeavyId in shared/combat.ts), and fc is 1 when that heavy was fully charged.
   */
  | {
      k: 'hit';
      by: number;
      c: number;
      x: number;
      z: number;
      dmg: number;
      style: StyleIndex;
      kill: 0 | 1;
      stagger: 0 | 1;
      hv?: number;
      fc?: 1;
    }
  /**
   * Player by released heavy attack h (HeavyId in shared/combat.ts) standing at x, z facing yaw, with c of a full
   * charge (0 to 1, two decimals) and f 1 when fully charged. l is how far a beam (Binary Lance) reached before a
   * wall or the mist, in meters; left out for other kinds. Sent at the hit moment, before the hits it caused (each
   * a 'hit' with hv) and before any 'shot' it set off, so effects can play even when it hits nothing.
   */
  | { k: 'heavy'; by: number; h: number; x: number; z: number; yaw: number; c: number; f?: 1; l?: number }
  /** A player's swing landed on nothing, so effects can still play at its hit moment. */
  | { k: 'swing'; by: number; x: number; z: number; yaw: number; style: StyleIndex }
  /** A creature bit a player. */
  | { k: 'bite'; c: number; v: number; x: number; z: number; dmg: number }
  /**
   * A projectile set off. The browser moves it on its own until the matching 'shotEnd'. form is left
   * out of a plain arrow. target is a creature id, or 0 for none, and turn is radians per second:
   * together they let the browser curve a homing bolt the way the server does. width is a crescent's, a wave's or
   * a piercing shot's, tip to tip. 'wave' is the Crescent Bit (katana heavy), 'pierce' the Piercing Bit (longbow
   * heavy). hv is the HeavyId when a heavy set it off (Bit Swarm's bolts are 'homing' with hv), and f is 1 when
   * that heavy was fully charged.
   */
  | {
      k: 'shot';
      id: number;
      by: number;
      x: number;
      z: number;
      yaw: number;
      speed: number;
      range: number;
      style: StyleIndex;
      form?: 'homing' | 'crescent' | 'wave' | 'pierce';
      target?: number;
      turn?: number;
      width?: number;
      hv?: number;
      f?: 1;
    }
  /** A projectile hit something, or fizzled out if hit is 0. splash is its area in meters. */
  | { k: 'shotEnd'; id: number; x: number; z: number; hit: 0 | 1; splash: number; style: StyleIndex }
  /** A meteor was called down on this spot and lands in delay seconds. radius is its area in meters. */
  | { k: 'meteor'; id: number; by: number; x: number; z: number; delay: number; radius: number; style: StyleIndex }
  /** A meteor landed. Each creature it damaged gets its own 'hit'. */
  | { k: 'meteorEnd'; id: number; by: number; x: number; z: number; radius: number; style: StyleIndex }
  /** Red Binary Dust bursts out of a corpse and flies to the player who earned it. */
  | { k: 'dust'; x: number; z: number; n: number; to: number }
  /**
   * A boss move's windup began. m is a BossMove id (shared/boss.ts), x, z, yaw where the boss stands, t the
   * windup seconds. tx, tz is the landing point for a leap and the aim point for every other move.
   * v is the player the move is following, for a warning that tracks someone until it locks (MeteorDive); 0 or
   * left out for none. There are no extra CreatureState values: the browser poses the boss from this event.
   */
  | { k: 'bossTell'; c: number; m: number; x: number; z: number; yaw: number; tx: number; tz: number; t: number; v?: number }
  /** A boss move's hit moment: swipe lands, charge starts running, leap lands, fireballs fly, stomp ring starts. */
  | { k: 'bossHit'; c: number; m: number; x: number; z: number; yaw: number }
  /**
   * A boss projectile set off. Its own event, not 'shot', because 'shot' carries a player id and a player weapon
   * style. Flies from x, z along yaw until the matching 'bossShotEnd'. r is its hit radius.
   * f is its BossShotForm (shared/boss.ts), left out for a plain fire orb. tg is a player it homes in on and tr the
   * radians per second it may turn toward them, using steerToward like a player's homing bolt; left out to fly
   * straight. The browser curves it toward where it draws that player, and 'bossShotEnd' corrects the end.
   */
  | {
      k: 'bossShot';
      id: number;
      c: number;
      x: number;
      z: number;
      yaw: number;
      speed: number;
      range: number;
      r: number;
      f?: number;
      tg?: number;
      tr?: number;
    }
  /**
   * A boss projectile hit a player (hit 1, v is that player) or burned out (hit 0, v is 0). fk 1 means it split
   * in two instead (a fork orb): the shards' own 'bossShot' events come in the same snapshot.
   */
  | { k: 'bossShotEnd'; id: number; x: number; z: number; hit: 0 | 1; v: number; fk?: 1 }
  /**
   * A move's aim point moved during its windup: where a MeteorDive will crash down. Sent as it follows its
   * target, and once more when it locks. The last one before the 'bossHit' is where it lands.
   */
  | { k: 'bossAim'; c: number; m: number; tx: number; tz: number }
  /**
   * Glyphs falling on marked spots (BinaryRain). p is x, z pairs, rounded to 0.1 m. The first lands d seconds after
   * this event and each next one s seconds after the one before, in order. r is each glyph's hit radius.
   */
  | { k: 'bossMarks'; c: number; m: number; p: number[]; d: number; s: number; r: number }
  /** A move's later blow, after its hit: a GravityWell collapsing at x, z, hurting everyone within r. */
  | { k: 'bossPulse'; c: number; m: number; x: number; z: number; r: number }
  /**
   * The boss leapt into the sky from x, z during its awakening (m is BossMove.Ascend): it is out of reach until it
   * crashes down at tx, tz, t seconds from now (its 'bossHit'). r is the crater's radius, where the crash does full
   * damage, and r2 the blast's, where it does less and throws people back. The landing never moves after this.
   */
  | { k: 'bossLaunch'; c: number; m: number; x: number; z: number; tx: number; tz: number; t: number; r: number; r2: number }
  /** The boss came back at x, z, a minute after it fell. The mist is back in the gate from now on. */
  | { k: 'bossSpawn'; c: number; x: number; z: number }
  /** The boss roars where it stands, x, z, to open a fight (BOSS_FIGHT.introSeconds before its first move). */
  | { k: 'bossRoar'; c: number; x: number; z: number }
  /**
   * Player v began walking in through the fog gate, from x, z on its start line. Their own snapshots carry
   * fogTime, counting down from FOG_WALK_SECONDS (shared/arena.ts), while they walk.
   */
  | { k: 'fogEnter'; v: number; x: number; z: number }
  /** A boss move hit a player for dmg. The player's own snapshot shows the knockback. */
  | { k: 'bossDmg'; c: number; m: number; v: number; dmg: number }
  /** The boss's stance broke at x, z: it collapses stunned for BOSS_STANCE.stunSeconds. */
  | { k: 'bossBreak'; c: number; x: number; z: number }
  /**
   * Player by started a critical on boss c, standing at x, z facing yaw. w is the weapon variant (0..2) and cls the
   * class's index in CLASSES (shared/classes.ts), so effects need no PlayerInfo lookup. The damage lands CRITICAL_IMPACT_TIME later.
   */
  | { k: 'crit'; by: number; c: number; x: number; z: number; yaw: number; w: number; cls: number }
  /** A critical's impact: dmg dealt to boss c at x, z (the boss's position), kill 1 if it died. */
  | { k: 'critHit'; by: number; c: number; x: number; z: number; dmg: number; kill: 0 | 1 }
  /** Boss c got up: its stun is over. */
  | { k: 'bossRise'; c: number }
  /** A player was hit in a solo duel or a party battle. */
  | { k: 'duelHit'; v: number; x: number; z: number; yaw: number; dmg: number }
  | { k: 'death'; v: number }
  | { k: 'respawn'; v: number }
  | { k: 'drink'; v: number };

/** Why the server said no to something. Only ever one of these fixed words, which the browser turns into text. */
export type RefusalReason =
  | 'duel_unavailable'
  | 'duel_in_progress'
  | 'party_unavailable'
  | 'party_full'
  | 'party_leader_only'
  | 'party_battle_unavailable'
  | 'party_battle_in_progress'
  | 'enemies_near'
  | 'interrupted'
  | 'grace_full'
  | 'not_resting'
  | 'too_far'
  | 'no_dust'
  | 'stat_maxed'
  | 'not_discovered'
  | 'try_again'
  /** Pressing interact at the mist from inside the arena during the fight: there's no way out but victory or death. */
  | 'fog_sealed'
  /** Travelling while in the boss fight. */
  | 'in_fight'
  /** Travelling while walking through the mist, in a critical, staggered, or mid attack, roll, drink or jump. */
  | 'busy'
  /** Travelling or resting again too soon after the last time (TRAVEL_COOLDOWN_SECONDS, REST_COOLDOWN_SECONDS). */
  | 'too_soon';

export type DuelAction =
  | { t: 'challenge'; player: number }
  | { t: 'duelReply'; id: number; accept: boolean }
  | { t: 'duelCancel'; id: number };

export type DuelStatus = Extract<ServerMessage, { t: 'duel' }>;

export type ServerMessage =
  | PartyUpdate
  | {
      t: 'duel';
      id: number;
      opponent: string;
      phase: 'incoming' | 'outgoing' | 'active' | 'declined' | 'cancelled' | 'expired' | 'disconnected' | 'won' | 'lost';
    }
  | {
      t: 'welcome';
      you: number;
      players: PlayerInfo[];
      snapshot: PlayerSnapshot[];
      binaryDust: number;
      /** Chest ids this save has already opened. */
      chests: number[];
      /** Binary Grace ids this save has already lit. */
      graces: number[];
      mapVersion: number;
    }
  | { t: 'join'; player: PlayerInfo }
  | { t: 'leave'; id: number }
  /**
   * a is the newest input of yours the server has applied. c and e are limited to what's near you, and b is only
   * there while you're in the boss fight. r is the whole seconds until a fallen boss comes back, sent only while it's
   * down and you're within BOSS_TIMER_RANGE of its arena.
   */
  | { t: 's'; a: number; p: PlayerSnapshot[]; c: CreatureSnapshot[]; e?: GameEvent[]; b?: BossSnapshot; r?: number }
  /** Your own totals changed. */
  | { t: 'self'; dust: number; kills: number }
  /** You opened a chest. Other players still see it closed. */
  | { t: 'chest'; id: number; dust: number; potion: 0 | 1 }
  /** You lit a Binary Grace for the first time on this save. */
  | { t: 'grace'; id: number }
  /** A player's public details changed, as when they raise a stat. */
  | { t: 'info'; player: PlayerInfo }
  /** The stat you asked for went up. */
  | { t: 'upgraded'; stat: StatKey }
  /** The server said no, or stopped you resting. */
  | { t: 'refused'; reason: RefusalReason }
  /** An achievement was earned. */
  | { t: 'unlock'; achievement: string }
  /** The account has no character yet. */
  | { t: 'no_character' };

export type ClientMessage =
  | DuelAction
  | PartyAction
  | {
      t: 'i';
      /** seq, mx, mz, yaw, flags */
      d: [number, number, number, number, number];
    }
  /** Asks to raise one stat by one. The server works out the cost for itself. */
  | { t: 'upgrade'; stat: StatKey }
  /**
   * Asks to travel to a grace you have lit, from anywhere (the world map), or from the grace you rest at. The server
   * checks shared/graces.ts travelBlock and its own cooldown first, and sits you down at the grace on arrival.
   */
  | { t: 'travel'; grace: number }
  /** Stand up from resting. */
  | { t: 'stand' }
  /** Which creature you're locked on to, or 0. A preference only: the server checks it each time you cast. */
  | { t: 'aim'; c: number };

export const FLAG_RUN = 1;
export const FLAG_DODGE = 2;
export const FLAG_ATTACK = 4;
export const FLAG_POTION = 8;
export const FLAG_INTERACT = 16;
export const FLAG_JUMP = 32;
// 64 is never used: older clients and checks treat it as outside the contract.
/** The heavy attack button went down this step (SimInput.heavy). */
export const FLAG_HEAVY = 128;
/** The heavy attack button is held this step (SimInput.heavyHold). */
export const FLAG_HEAVY_HOLD = 256;
/** Every flag bit in the contract, OR'd together. It is a mask, not a range: check flags with flagsValid. */
export const MAX_FLAGS =
  FLAG_RUN | FLAG_DODGE | FLAG_ATTACK | FLAG_POTION | FLAG_INTERACT | FLAG_JUMP | FLAG_HEAVY | FLAG_HEAVY_HOLD;

/** True for a whole number made only of the flag bits above. */
export function flagsValid(flags: unknown): flags is number {
  return Number.isInteger(flags) && (flags as number) >= 0 && (flags as number) <= MAX_FLAGS && ((flags as number) & ~MAX_FLAGS) === 0;
}

export const WS_CLOSE_REPLACED = 4003;
export const WS_CLOSE_EXPIRED = 4001;
/** The session was logged out (its row in the sessions table is gone). The browser treats it like expired. */
export const WS_CLOSE_REVOKED = 4004;
export const WS_CLOSE_ABUSE = 4008;
