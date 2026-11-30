/**
 * The boss arena's shared rules: who counts as inside it, where the fog gate can be used, and the mist wall the
 * player simulation treats as solid while the boss lives. Shared so that the server's rules, the browser's
 * prediction and its prompts always agree. Like shared/collision.ts it uses only + - * / and sqrt, so every
 * browser gets the same answer as the server. The numbers for where things are live in shared/layout.ts.
 *
 * How the gate works (SPEC.md has the whole story):
 * - While the boss is alive the server sets ARENA_FOG on every player, and stepPlayer pushes them out of the mist
 *   slab, so nobody can walk in or out through it.
 * - Pressing interact in front of the mist (canEnterFog) makes the server start a walk through it: it puts the
 *   player on the start line (fogWalkStart) and sets fogTime. stepPlayer then walks them in on its own.
 * - A living player inside the arena while the boss is alive is in the fight: the server sets ARENA_FIGHT on them.
 */
import { ARENA, ARENA_ARRIVAL, FOG_GATE } from './layout.js';
import type { MapGrace } from './mapTypes.js';

/** SimState.arena bit: the fog gate's mist is solid, because the boss is alive. Set by the server on everyone. */
export const ARENA_FOG = 1;
/** SimState.arena bit: this player is in the boss fight. Only then does sprinting cost stamina. */
export const ARENA_FIGHT = 2;

/** Seconds a walk through the mist lasts, from the server starting it to standing inside. */
export const FOG_WALK_SECONDS = 2;
/** The walk begins with a hand reaching into the mist, standing still, for this long. */
export const FOG_REACH_SECONDS = 0.35;
/** The walk starts this far out from the mist's centre line, on the road side... */
export const FOG_WALK_START = 1.7;
/** ...and goes this far inward along the gate's normal, ending inside the arena. */
export const FOG_WALK_DISTANCE = 4;
/** Meters per second while walking through, after the reach. */
export const FOG_WALK_SPEED = FOG_WALK_DISTANCE / (FOG_WALK_SECONDS - FOG_REACH_SECONDS);
/** A player's centre must be within this of the mist's centre line, on the road side, to start the walk. */
export const FOG_INTERACT_ALONG = 3.6;
/** A start nearer a post than this is moved toward the middle, so nobody walks through a post. */
export const FOG_SIDE_MARGIN = 1;
/** The facing for walking in: straight through the gate, away from the road. */
export const FOG_WALK_YAW = Math.atan2(-FOG_GATE.nx, -FOG_GATE.nz);

export interface GateSpot {
  x: number;
  z: number;
  yaw: number;
}

/** Squared distance from the arena's centre. */
export function arenaDistanceSquared(x: number, z: number): number {
  const dx = x - ARENA.x;
  const dz = z - ARENA.z;
  return dx * dx + dz * dz;
}

/** True inside the arena's circle. The wall stands on its edge, so only the gate leads in or out. */
export function isInsideArena(x: number, z: number): boolean {
  return arenaDistanceSquared(x, z) <= ARENA.radius * ARENA.radius;
}

/** How far a point is from the mist's centre line, along the gate's normal: positive on the road side. */
export function gateAlong(x: number, z: number): number {
  return (x - FOG_GATE.x) * FOG_GATE.nx + (z - FOG_GATE.z) * FOG_GATE.nz;
}

/** How far a point is from the middle of the opening, along the wall. */
export function gateAcross(x: number, z: number): number {
  return (x - FOG_GATE.x) * FOG_GATE.nz - (z - FOG_GATE.z) * FOG_GATE.nx;
}

/** True where pressing interact starts a walk in: on the road side, close to the mist, between the posts. */
export function canEnterFog(x: number, z: number): boolean {
  const along = gateAlong(x, z);
  const across = gateAcross(x, z);
  return along > 0 && along <= FOG_INTERACT_ALONG && across >= -FOG_GATE.halfWidth && across <= FOG_GATE.halfWidth;
}

/** True where a player inside is pressing up against the mist, as if trying to leave (for the "sealed" notice). */
export function isAtFogFromInside(x: number, z: number): boolean {
  const along = gateAlong(x, z);
  const across = gateAcross(x, z);
  return along < 0 && along >= -FOG_INTERACT_ALONG && across >= -FOG_GATE.halfWidth && across <= FOG_GATE.halfWidth;
}

/** Where the walk in starts for a player standing at x, z: on the start line, kept clear of the posts. */
export function fogWalkStart(x: number, z: number, out: GateSpot): GateSpot {
  const limit = FOG_GATE.halfWidth - FOG_SIDE_MARGIN;
  const across = Math.max(-limit, Math.min(limit, gateAcross(x, z)));
  out.x = FOG_GATE.x + FOG_GATE.nx * FOG_WALK_START + FOG_GATE.nz * across;
  out.z = FOG_GATE.z + FOG_GATE.nz * FOG_WALK_START - FOG_GATE.nx * across;
  out.yaw = FOG_WALK_YAW;
  return out;
}

/**
 * The mist as a wall: pushes a circle out of the slab, straight back along the gate's normal to whichever side
 * its centre is on. Beside the opening it does nothing, since the wall's posts are ordinary colliders there.
 * True if it moved the circle.
 */
export function pushOutOfFog(position: { x: number; z: number }, radius: number): boolean {
  const along = gateAlong(position.x, position.z);
  const across = gateAcross(position.x, position.z);
  const side = FOG_GATE.halfWidth + radius;
  if (across > side || across < -side) return false;
  const limit = FOG_GATE.halfDepth + radius;
  if (along >= limit || along <= -limit) return false;
  const move = (along >= 0 ? limit : -limit) - along;
  position.x += move * FOG_GATE.nx;
  position.z += move * FOG_GATE.nz;
  return true;
}

/**
 * Where someone travelling to the boss grace arrives while the boss lives: just inside the gate, facing in.
 * share is 0 to 1 (from the server's random) and spreads arrivals sideways.
 */
export function arenaArrival(share: number, out: GateSpot): GateSpot {
  const offset = (Math.max(0, Math.min(1, share)) * 2 - 1) * ARENA_ARRIVAL.spread;
  out.x = ARENA_ARRIVAL.x + offset;
  out.z = ARENA_ARRIVAL.z;
  out.yaw = ARENA_ARRIVAL.yaw;
  return out;
}

/** True for the grace inside a boss's arena, which follows its own rules. */
export function isBossGrace(grace: MapGrace | undefined | null): boolean {
  return grace?.boss === true;
}
