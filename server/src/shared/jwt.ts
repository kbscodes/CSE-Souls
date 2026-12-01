import { createHash, randomBytes } from 'node:crypto';
import jwt from 'jsonwebtoken';

export const SESSION_COOKIE = 'session';
export const JWT_ALGORITHM = 'RS256' as const;
export const JWT_ISSUER = 'cse-souls-auth';
export const JWT_AUDIENCE = 'cse-souls-app';

export const PRIVATE_KEY_PATH = '/keys/private/jwt-private.pem';
export const PUBLIC_KEY_PATH = '/keys/public/jwt-public.pem';

/** A session id (the JWT's jti) is this many random bytes, written as base64url: 43 characters. */
const SESSION_ID_BYTES = 32;
const SESSION_ID_PATTERN = /^[A-Za-z0-9_-]{43}$/;

export interface SessionClaims {
  /** User id. */
  sub: string;
  username: string;
  /** Per-session XSRF token. Signed into the JWT, so it cannot be swapped or forged. */
  xsrf: string;
  exp: number;
  /**
   * The session's random id. Only its SHA-256 (sessionIdHash) is stored, in the sessions table, while the session
   * is live: logging out deletes the row, and the app refuses a token whose row is gone. Identity still comes only
   * from the verified claims; the row only says whether this login has been ended.
   */
  jti: string;
}

/** A fresh session id for a new login. The auth server signs it into the JWT as jwtid. */
export function newSessionId(): string {
  return randomBytes(SESSION_ID_BYTES).toString('base64url');
}

/** What the sessions table stores for a session id: its SHA-256, 32 bytes. The id itself is never stored. */
export function sessionIdHash(jti: string): Buffer {
  return createHash('sha256').update(jti, 'utf8').digest();
}

/**
 * Local verification only: no database lookup and no call to the auth server. Callers that act for the user
 * must also check the session is still live (its row in the sessions table, by sessionIdHash(claims.jti)).
 * The algorithm list is pinned, so `alg: none` and HS256-signed-with-the-public-key tokens are rejected, and so
 * is any token missing an exp or a well-formed jti claim (every token from before sessions existed).
 */
export function verifySessionToken(token: unknown, publicKey: string): SessionClaims | null {
  if (typeof token !== 'string' || token.length === 0) return null;
  try {
    const claims = jwt.verify(token, publicKey, {
      algorithms: [JWT_ALGORITHM],
      issuer: JWT_ISSUER,
      audience: JWT_AUDIENCE,
    });
    if (
      typeof claims !== 'object' ||
      typeof claims.sub !== 'string' ||
      typeof claims.username !== 'string' ||
      typeof claims.xsrf !== 'string' ||
      typeof claims.exp !== 'number' ||
      typeof claims.jti !== 'string' ||
      !SESSION_ID_PATTERN.test(claims.jti)
    ) {
      return null;
    }
    return { sub: claims.sub, username: claims.username, xsrf: claims.xsrf, exp: claims.exp, jti: claims.jti };
  } catch {
    return null;
  }
}
