-- Server-side sessions, so that logging out really ends a login (SPEC2.md section 11).
-- Every JWT carries a random session id (its jti claim). Only the SHA-256 of that id is stored here, so a copy of
-- this table can't be turned back into a working token. The auth server adds the row at login and register and
-- deletes it on logout. The app checks the row on every API request and WebSocket handshake, and closes open game
-- sockets whose row is gone. Identity still comes only from the verified JWT; this table only says "still live".
-- Tokens issued before this migration have no jti and are refused, so everyone logs in once more.
CREATE TABLE sessions (
    jti_hash   BYTEA PRIMARY KEY CHECK (octet_length(jti_hash) = 32),
    user_id    UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    expires_at TIMESTAMPTZ NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX sessions_user_id_idx ON sessions (user_id);
CREATE INDEX sessions_expires_at_idx ON sessions (expires_at);
