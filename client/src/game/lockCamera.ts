/**
 * The camera while locked on.
 *
 * Locking on keeps the camera you already had: the same distance (the scroll wheel's), the same pivot height
 * above your feet and the same pitch. All it does is turn the yaw so the target stays in front of you, plus at
 * most a small look upward at a tall target (a slight pitch offset and a raised look point). Both ease in when a
 * lock starts and ease back out when it ends, and the yaw stays wherever it was when the lock lets go.
 *
 * How GameClient uses it (the integrator wires this; nothing else changes the camera for a lock):
 *   1. Own one: `private readonly lockCamera = new LockCamera();`
 *   2. Remove `bigLock`, `BIG_LOCK_*`, `LOCK_PITCH`, `LOCK_MAX_PITCH`, `LOCK_PITCH_FOLLOW` and the lock part of
 *      `LOOK_RAISE_*` / `lookRaise`. The pivot goal in the frame loop is always `CAMERA_PIVOT_HEIGHT` (no raise).
 *   3. In `steerCamera`, after the critical / rest checks and in place of the old `else if (aim) { ... }` branch:
 *        `else if (this.lockCamera.steer(seconds, this, playerX, playerZ, this.lockOn.aim)) { this.recentering = false; }`
 *      followed by the existing stick / recenter branches. (GameClient's `yaw` field satisfies `{ yaw: number }`;
 *      a small `{ get yaw, set yaw }` adapter works too.) While resting or in your own critical, still call
 *      `this.lockCamera.steer(seconds, this, playerX, playerZ, null)` so the offsets ease back (it leaves the yaw alone).
 *      Easiest: call it once at the top with `aim = (this.inMyCritical || this.restGrace) ? null : this.lockOn.aim`
 *      and use its return value to skip the free-look branches.
 *   4. In `placeCamera`: `const pitch = this.pitch + this.lockCamera.pitchOffset;` used for both the horizontal
 *      share and the height, and `wanted = usual` (the scroll distance, or the rest distance at a grace).
 *   5. The look point: `this.lookPoint.y += this.lockCamera.lookRaise;`
 *   6. On a reset of the view (respawn, travel, new scene), call `this.lockCamera.reset()`.
 *
 * No allocation per frame.
 */

/** Radians per second the yaw turns toward the target (exponential ease). */
const TURN_RATE = 7;
/** Closer than this along the ground, the target's direction would spin, so the yaw holds. */
const HOLD_DISTANCE = 0.6;
/** The camera's pivot height above your feet (GameClient's CAMERA_PIVOT_HEIGHT). */
const PIVOT_HEIGHT = 1.3;
/** Below this elevation (radians) the target is framed already and the pitch is left exactly as it was. */
const ELEVATION_FREE = 0.25;
const PITCH_SHARE = 0.35;
const PITCH_MAX = 0.12;
const RAISE_SHARE = 0.15;
const RAISE_MAX = 0.45;
/** How quickly the framing offsets ease in and out. */
const FRAME_RATE = 4;

function wrapAngle(angle: number): number {
  return Math.atan2(Math.sin(angle), Math.cos(angle));
}

function clamp(value: number, low: number, high: number): number {
  return value < low ? low : value > high ? high : value;
}

export class LockCamera {
  private pitchNow = 0;
  private raiseNow = 0;

  /** Added to the camera's pitch while locked: 0 to -0.12 (looking up a little at a tall target). Eases in and out. */
  get pitchOffset(): number {
    return this.pitchNow;
  }

  /** Meters the look point rises: 0 to 0.45. Eases in and out. */
  get lookRaise(): number {
    return this.raiseNow;
  }

  /**
   * Call every frame from GameClient.steerCamera, before placing the camera. aim is LockOn.aim (the target's chest)
   * or null. With a target, turns view.yaw toward it at about 7/s (holding when it's within 0.6 m) and eases the
   * offsets toward their framing values; without one, eases them back to 0 and leaves the yaw alone. It never
   * touches the distance or the pivot. Returns true while it steered the yaw (skip the free-look branches then).
   */
  steer(
    seconds: number,
    view: { yaw: number },
    playerX: number,
    playerZ: number,
    aim: { x: number; y: number; z: number } | null,
  ): boolean {
    const step = Number.isFinite(seconds) && seconds > 0 ? Math.min(seconds, 0.25) : 0;
    const frame = 1 - Math.exp(-FRAME_RATE * step);
    if (!aim) {
      this.pitchNow += (0 - this.pitchNow) * frame;
      this.raiseNow += (0 - this.raiseNow) * frame;
      if (Math.abs(this.pitchNow) < 1e-4) this.pitchNow = 0;
      if (Math.abs(this.raiseNow) < 1e-4) this.raiseNow = 0;
      return false;
    }

    const dx = aim.x - playerX;
    const dz = aim.z - playerZ;
    const flat = Math.hypot(dx, dz);
    if (flat > HOLD_DISTANCE) {
      const turn = 1 - Math.exp(-TURN_RATE * step);
      view.yaw = wrapAngle(view.yaw + wrapAngle(Math.atan2(dx, dz) - view.yaw) * turn);
    }

    const rise = aim.y - PIVOT_HEIGHT;
    const elevation = Math.atan2(rise, Math.max(flat, HOLD_DISTANCE));
    const pitchGoal = -clamp((elevation - ELEVATION_FREE) * PITCH_SHARE, 0, PITCH_MAX);
    const raiseGoal = clamp(rise * RAISE_SHARE, 0, RAISE_MAX);
    this.pitchNow += (pitchGoal - this.pitchNow) * frame;
    this.raiseNow += (raiseGoal - this.raiseNow) * frame;
    return true;
  }

  /** Drops the framing at once, for a respawn, a travel or a new scene. The yaw is the caller's. */
  reset(): void {
    this.pitchNow = 0;
    this.raiseNow = 0;
  }
}
