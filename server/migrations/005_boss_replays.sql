CREATE TABLE boss_replays (
  id BIGSERIAL PRIMARY KEY,
  started_at TIMESTAMPTZ NOT NULL,
  duration_ms INTEGER NOT NULL,
  outcome TEXT NOT NULL CHECK (outcome IN ('victory', 'reset', 'limit')),
  boss_name TEXT NOT NULL,
  participants JSONB NOT NULL,
  header JSONB NOT NULL
);
CREATE TABLE boss_replay_chunks (
  replay_id BIGINT NOT NULL REFERENCES boss_replays(id) ON DELETE CASCADE,
  chunk_index INTEGER NOT NULL,
  data JSONB NOT NULL,
  PRIMARY KEY (replay_id, chunk_index)
);
