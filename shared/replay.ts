import type { CreatureSnapshot, GameEvent, PlayerInfo, PlayerSnapshot } from './protocol.js';

export type ReplayOutcome = 'victory' | 'reset' | 'limit';
export interface ReplayFrame {
  ms: number;
  players: PlayerSnapshot[];
  boss: CreatureSnapshot;
  hp: number;
  stance: number;
}
export interface ReplayEvent { ms: number; event: GameEvent }
export interface BossReplay {
  version: 1;
  mapVersion: number;
  startedAt: string;
  durationMs: number;
  outcome: ReplayOutcome;
  bossName: string;
  maxHealth: number;
  arena: { x: number; z: number; radius: number };
  participants: PlayerInfo[];
  frames: ReplayFrame[];
  events: ReplayEvent[];
}
export interface ReplaySummary {
  id: string;
  startedAt: string;
  durationMs: number;
  outcome: ReplayOutcome;
  bossName: string;
  participants: string[];
}

/** Binary search keeps seeking cheap even for a long recording. */
export function replayFrameIndex(frames: readonly ReplayFrame[], ms: number): number {
  let lo = 0;
  let hi = frames.length - 1;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (frames[mid].ms <= ms) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}
