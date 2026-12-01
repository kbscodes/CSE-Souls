import type { BossReplay } from '../../../shared/replay.js';
import { pool } from '../shared/db.js';
import { log } from '../shared/logger.js';

let pending = 0;
/** Bounded saves cannot build an unbounded queue if Postgres is down. */
export async function saveReplay(replay: BossReplay): Promise<void> {
  if (pending >= 3) {
    log('error', 'replay_save_queue_full', {});
    return;
  }
  pending += 1;
  const { frames, events, ...header } = replay;
  try {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const result = await client.query<{ id: string }>(
        `INSERT INTO boss_replays (started_at, duration_ms, outcome, boss_name, participants, header)
         VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`,
        [replay.startedAt, replay.durationMs, replay.outcome, replay.bossName,
          JSON.stringify(replay.participants.map((p) => p.username)), JSON.stringify(header)],
      );
      const id = result.rows[0].id;
      let eventIndex = 0;
      for (let i = 0; i < frames.length; i += 100) {
        const batch = frames.slice(i, i + 100);
        const end = i + 100 < frames.length ? frames[i + 100].ms : Infinity;
        const first = eventIndex;
        while (eventIndex < events.length && events[eventIndex].ms < end) eventIndex += 1;
        await client.query('INSERT INTO boss_replay_chunks VALUES ($1,$2,$3)',
          [id, i / 100, JSON.stringify({ frames: batch, events: events.slice(first, eventIndex) })]);
      }
      // Keep the most recent 100 encounters; child chunks are removed by the foreign key.
      await client.query('DELETE FROM boss_replays WHERE id IN (SELECT id FROM boss_replays ORDER BY id DESC OFFSET 100)');
      await client.query('COMMIT');
      log('info', 'boss_replay_saved', { id, outcome: replay.outcome });
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally { client.release(); }
  } catch (error) {
    log('error', 'boss_replay_save_failed', { message: String(error) });
  } finally { pending -= 1; }
}
