import { pool } from '../shared/db.js';
import { sessionIdHash, type SessionClaims } from '../shared/jwt.js';
import { log } from '../shared/logger.js';

/**
 * Whether a login is still live: its row in the sessions table (by sessionIdHash(jti)) exists and hasn't expired.
 * This is a revocation check only. Identity always comes from the locally verified JWT; the row just says whether
 * that login has been ended by logging out. SPEC2.md section 11a.
 */
export interface SessionChecker {
  /**
   * For REST and the WebSocket handshake. Answers (both true and false) are cached for CACHE_MS, so logging out
   * takes effect on REST within about 2 s. A database error answers false (fail closed). Never throws.
   */
  isLive(claims: SessionClaims): Promise<boolean>;
  /**
   * For the open-socket sweep: which of these session hashes are still live, as lowercase hex strings. One query,
   * no cache. Throws on a database error so the caller can decide (the sweep skips that round). Empty in, empty out.
   */
  liveHashes(hashes: readonly Buffer[]): Promise<Set<string>>;
}

export type SessionQuery = (text: string, params: unknown[]) => Promise<{ rows: any[] }>;

const CACHE_MS = 2000;
const CACHE_MAX_ENTRIES = 10_000;
const ERROR_LOG_EVERY_MS = 10_000;

interface CacheEntry {
  live: boolean;
  until: number;
  /** The user id the answer was given for. A token for another user with the same jti can't reuse it. */
  sub: string;
}

export function createSessionChecker(query: SessionQuery): SessionChecker {
  const cache = new Map<string, CacheEntry>();
  /** Lookups already on their way, so a burst of requests for one session sends one query. */
  const pending = new Map<string, Promise<boolean>>();
  let lastErrorLogAt = -Infinity;

  function remember(jti: string, sub: string, live: boolean): void {
    if (cache.size >= CACHE_MAX_ENTRIES) cache.clear();
    cache.set(jti, { live, until: Date.now() + CACHE_MS, sub });
  }

  async function lookUp(claims: SessionClaims): Promise<boolean> {
    try {
      const { rows } = await query(
        'SELECT 1 FROM sessions WHERE jti_hash = $1 AND user_id = $2 AND expires_at > NOW()',
        [sessionIdHash(claims.jti), claims.sub],
      );
      const live = rows.length > 0;
      remember(claims.jti, claims.sub, live);
      return live;
    } catch (error) {
      // Not cached: the next request asks again, so a short database hiccup doesn't lock people out for long.
      const now = Date.now();
      if (now - lastErrorLogAt >= ERROR_LOG_EVERY_MS) {
        lastErrorLogAt = now;
        log('warn', 'session_check_failed', { message: error instanceof Error ? error.message : String(error) });
      }
      return false;
    }
  }

  return {
    isLive(claims) {
      const cached = cache.get(claims.jti);
      if (cached && cached.until > Date.now() && cached.sub === claims.sub) return Promise.resolve(cached.live);
      const key = `${claims.jti}|${claims.sub}`;
      const inFlight = pending.get(key);
      if (inFlight) return inFlight;
      const lookup = lookUp(claims).finally(() => pending.delete(key));
      pending.set(key, lookup);
      return lookup;
    },

    async liveHashes(hashes) {
      if (hashes.length === 0) return new Set();
      const { rows } = await query(
        'SELECT jti_hash FROM sessions WHERE jti_hash = ANY($1::bytea[]) AND expires_at > NOW()',
        [hashes],
      );
      return new Set(rows.map((row: { jti_hash: Buffer }) => row.jti_hash.toString('hex')));
    },
  };
}

/** The app server's one checker, shared by the REST middleware (index.ts) and the game socket (realtime.ts). */
export const sessions = createSessionChecker((text, params) => pool.query(text, params));
