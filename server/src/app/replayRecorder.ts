import type { BossReplay, ReplayEvent, ReplayFrame } from '../../../shared/replay.js';
import type { GameEvent, PlayerInfo } from '../../../shared/protocol.js';
import { TICK_RATE } from '../../../shared/sim.js';

export interface EncounterSample {
  tick: number;
  engaged: boolean;
  alive: boolean;
  frame: Omit<ReplayFrame, 'ms'>;
  participants: PlayerInfo[];
  events: GameEvent[];
}
/** Observes authoritative state only; never sends inputs or changes the live world. */
export class ReplayRecorder {
  private active: BossReplay | null = null;
  private startTick = 0;
  private bytes = 0;
  private limited = false;
  constructor(
    private readonly header: Pick<BossReplay, 'mapVersion' | 'bossName' | 'maxHealth' | 'arena'>,
    private readonly finish: (replay: BossReplay) => void,
    private readonly maxDurationMs = 15 * 60 * 1000,
    private readonly maxBytes = 16 * 1024 * 1024,
  ) {}

  observe(sample: EncounterSample): void {
    if (!sample.engaged || !sample.alive) this.limited = false;
    if (!this.active) {
      if (!sample.engaged || !sample.alive || this.limited) return;
      this.startTick = sample.tick;
      this.bytes = 0;
      this.active = {
        ...this.header, version: 1, startedAt: new Date().toISOString(), durationMs: 0,
        outcome: 'reset', participants: [], frames: [], events: [],
      };
    }
    const replay = this.active;
    const ms = Math.round((sample.tick - this.startTick) * 1000 / TICK_RATE);
    for (const info of sample.participants) {
      if (!replay.participants.some((p) => p.id === info.id)) {
        // Copy appearance/stats: later upgrades must not rewrite a recording.
        replay.participants.push(structuredClone(info));
      }
    }
    const events: ReplayEvent[] = sample.events.map((event) => ({ ms, event }));
    replay.events.push(...events);
    this.bytes += JSON.stringify(events).length * 2;
    const ended = !sample.alive || !sample.engaged;
    const limit = ms >= this.maxDurationMs || this.bytes >= this.maxBytes;
    if ((sample.tick - this.startTick) % 3 === 0 || ended || limit) {
      const frame = { ...sample.frame, ms };
      replay.frames.push(frame);
      this.bytes += JSON.stringify(frame).length * 2;
    }
    if (ended || limit) {
      replay.durationMs = ms;
      replay.outcome = !sample.alive ? 'victory' : !sample.engaged ? 'reset' : 'limit';
      this.active = null;
      this.limited = limit && !ended;
      this.finish(replay);
    }
  }
}
