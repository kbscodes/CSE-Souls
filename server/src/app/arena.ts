/**
 * Hartlof The Bull's arena: who is in the boss fight, from the server's own state alone.
 *
 * A fighter is a player who is alive, still connected, not walking through the fog gate, and inside the arena's
 * circle, while the boss is alive. The mist makes the arena's edge and the fight the same thing, so every edge case
 * (joining by the gate or by travel, dying, leaving, the boss coming back with people inside) follows from
 * recounting that every tick. SPEC.md section 6 has the rules (R1 to R19) this follows.
 *
 * World steps it every tick, right after the creatures. It:
 * - sets SimState.arena on every player: ARENA_FOG while the boss is alive (the mist is solid), ARENA_FIGHT on the
 *   fighters (sprinting costs stamina only then). Snapshots carry the bits, and prediction uses them;
 * - starts a fight when the first fighter appears, and rescales the boss whenever the count changes;
 * - ends a fight left empty for BOSS_FIGHT.emptySeconds, held open while someone is still walking in.
 * With no boss in the world (most staged tests) it does nothing at all.
 *
 * The awakening (SPEC2.md 6.1) changes nothing here: while the boss is up in the sky it is still alive, so the mist
 * stays up and the fight goes on round its warning marker. If the fight empties while it is up, endFight puts it
 * straight home, crater and all cleared. Map travel refuses fighters ('in_fight'), so only a non-fighter can travel
 * in through the boss's grace, and the next step counts them.
 */
import { ARENA_FIGHT, ARENA_FOG, isInsideArena } from '../../../shared/arena.js';
import { BOSS_FIGHT } from '../../../shared/boss.js';
import { TICK_DT } from '../../../shared/sim.js';
import type { Creature, CreatureField, CreatureTarget } from './creatures.js';

export class BossArena {
  /** This tick's fighters. Rebuilt in place every tick, so it never allocates. */
  readonly fighters: CreatureTarget[] = [];
  /** Seconds the running fight has had no fighter and nobody walking in. */
  private emptyFor = 0;

  constructor(
    private readonly players: readonly CreatureTarget[],
    private readonly field: CreatureField,
  ) {}

  /** The arena's boss, if the world has one. */
  get boss(): Creature | null {
    return this.field.bosses[0] ?? null;
  }

  /** True while the boss is alive, which is also while the mist is up. */
  get bossAlive(): boolean {
    const boss = this.boss;
    return boss !== null && boss.alive;
  }

  /** True while a boss exists and is dead or gone: the respawn window, when the mist is down. */
  get bossDown(): boolean {
    const boss = this.boss;
    return boss !== null && !boss.alive;
  }

  /** How many players are in the fight. */
  get count(): number {
    return this.fighters.length;
  }

  /** 1, or 2 after the boss's change at half health. */
  get phase(): number {
    return this.boss?.boss?.phase ?? 1;
  }

  /** True while this player is in the fight: as of the last step, and still alive and connected. */
  isFighter(player: CreatureTarget): boolean {
    return !player.gone && player.state.deadTime <= 0 && (player.state.arena & ARENA_FIGHT) !== 0;
  }

  /** Whole seconds until a fallen boss comes back, or 0 while it's alive (or there is none). */
  secondsUntilBack(): number {
    const boss = this.boss;
    if (!boss || boss.alive) return 0;
    return Math.ceil(this.field.secondsUntilBack(boss) - 1e-6);
  }

  step(): void {
    const boss = this.boss;
    this.fighters.length = 0;
    if (!boss) return;
    const alive = boss.alive;
    const fog = alive ? ARENA_FOG : 0;
    let walking = false;
    for (const player of this.players) {
      const { state } = player;
      let fighter = false;
      if (alive && !player.gone && state.deadTime <= 0) {
        if (state.fogTime > 0) walking = true;
        else fighter = isInsideArena(state.x, state.z);
      }
      // R1: the mist bit on everyone, so prediction agrees everywhere; the fight bit on fighters.
      state.arena = fog | (fighter ? ARENA_FIGHT : 0);
      if (fighter) this.fighters.push(player);
    }
    if (!alive) {
      this.emptyFor = 0;
      return;
    }
    const count = this.fighters.length;
    // R4, R5: health, stance and poise follow the count, keeping the share left.
    this.field.setFighters(boss, count);
    if (count > 0) {
      this.emptyFor = 0;
      // R3: a new fighter who was resting (at the lectern when the boss came back) stands up.
      for (const player of this.fighters) {
        if (player.state.resting > 0) player.state.resting = 0;
      }
      // R2: the first fighter starts the fight.
      if (!this.field.isFighting(boss)) this.field.startFight(boss);
      return;
    }
    if (!this.field.isFighting(boss)) return;
    // R6: nobody left. Someone still walking in through the mist keeps it open for them.
    if (walking) {
      this.emptyFor = 0;
      return;
    }
    this.emptyFor += TICK_DT;
    if (this.emptyFor >= BOSS_FIGHT.emptySeconds - 1e-6) {
      this.emptyFor = 0;
      this.field.endFight(boss);
    }
  }
}
