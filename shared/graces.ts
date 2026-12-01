/** Rules for Binary Graces, the places where players rest. Shared so the browser can show what the server will allow. */
import { ARENA_FIGHT, isBossGrace } from './arena.js';
import { BOSS_NAME } from './boss.js';
import { BOSS_GRACE_FALLBACK_ID } from './layout.js';
import type { MapGrace } from './mapTypes.js';
import type { SimState } from './sim.js';

/** Walking this close lights a grace for good, on this save. */
export const GRACE_DISCOVER_RADIUS = 9;
/** How close you must be to rest, and to do anything in the menu. */
export const GRACE_REST_RANGE = 3;
/** Enough room for a party. Seats keep sitting players from overlapping. */
export const GRACE_SEATS = 8;
export const GRACE_SEAT_RADIUS = 1.9;
/** A hunter this close stops you from resting, and interrupts you if you already are. Just past the ward, so hunters can reach it. */
export const REST_DANGER_RADIUS = 12;

export function graceSeat(grace: { x: number; z: number }, seat: number): { x: number; z: number; yaw: number } {
  const angle = (seat / GRACE_SEATS) * Math.PI * 2;
  const x = grace.x + Math.sin(angle) * GRACE_SEAT_RADIUS;
  const z = grace.z + Math.cos(angle) * GRACE_SEAT_RADIUS;
  return { x, z, yaw: Math.atan2(grace.x - x, grace.z - z) };
}

export function findGrace<T extends MapGrace>(graces: readonly T[], id: number): T | undefined {
  return graces.find((grace) => grace.id === id);
}

/** Saves per account. Each is a whole character. Migration 007_ten_saves.sql allows slots 1 to 10. */
export const SAVE_SLOTS = 10;

/** A save slot from the outside world, or null. Only ever an integer from 1 to SAVE_SLOTS. */
export function parseSlot(value: unknown): number | null {
  return Number.isInteger(value) && (value as number) >= 1 && (value as number) <= SAVE_SLOTS ? (value as number) : null;
}

/* ---------- Travel from the world map ---------- */

/** Seconds a player must wait between travels. The server refuses sooner ones with 'too_soon'. */
export const TRAVEL_COOLDOWN_SECONDS = 2;
/** Seconds between sitting down at a grace and sitting down again (rest, stand, rest). Refused with 'too_soon'. */
export const REST_COOLDOWN_SECONDS = 1;

/** Why travelling isn't possible right now. The map shows TRAVEL_BLOCK_TEXT for it and doesn't ask the server. */
export type TravelBlock = 'dead' | 'in_fight' | 'busy';

export const TRAVEL_BLOCK_TEXT: Readonly<Record<TravelBlock, string>> = {
  dead: 'You cannot travel while you are dead.',
  in_fight: 'You cannot travel during a boss fight.',
  busy: 'Finish what you are doing, then travel.',
};

export type TravelState = Pick<
  SimState,
  'deadTime' | 'arena' | 'fogTime' | 'criticalTime' | 'staggerTime' | 'attackTime' | 'dodgeTime' | 'drinkTime' | 'jumpTime'
>;

/**
 * Whether this player may travel now, by their own state. The server runs the same check on its own copy (plus
 * its cooldown, the grace being lit, and the destination's hunters), so the browser's answer is only a preview.
 * Resting is fine: travelling from a grace stands you up there and sits you down at the other one.
 */
export function travelBlock(state: TravelState): TravelBlock | null {
  if (state.deadTime > 0) return 'dead';
  if ((state.arena & ARENA_FIGHT) !== 0) return 'in_fight';
  if (
    state.fogTime > 0 ||
    state.criticalTime > 0 ||
    state.staggerTime > 0 ||
    state.attackTime > 0 ||
    state.dodgeTime > 0 ||
    state.drinkTime > 0 ||
    state.jumpTime > 0
  ) {
    return 'busy';
  }
  return null;
}

/**
 * The line under a grace's name in its menu, after sitting down. Sitting always makes the grace your way back,
 * except that the boss's own grace only works while the boss is down: if it comes back, a fall brings you to the
 * grace outside its gate instead (server/src/app/combat.ts usableHome).
 */
export function restLine(grace: MapGrace | undefined, graces: readonly MapGrace[]): string {
  const full = 'Rested. Health, magic, stamina and potions are full.';
  if (!grace) return full;
  if (isBossGrace(grace)) {
    const fallback = findGrace(graces, BOSS_GRACE_FALLBACK_ID)?.name ?? 'the gate';
    return `${full} If you fall while ${BOSS_NAME} is awake, you come back at ${fallback}.`;
  }
  return `${full} You will come back here if you fall.`;
}
