/**
 * Storage for login codes and sessions.
 *
 * Kept out of db.ts because everything here is security-sensitive in a way the
 * billing tables are not: every limit is enforced by the SQL in this file, not
 * by the callers.
 *
 * THE RULE FOR THIS FILE: a limit is checked and spent in ONE statement. D1 runs
 * statements one at a time, so a statement cannot be raced; a SELECT followed by
 * an UPDATE can, because every request in a burst finishes its SELECT before the
 * first UPDATE lands. That was the original bug here.
 *
 * THE OTHER RULE: no limit may end in refusing the real user, because anybody
 * who knows an operator's address (it is printed on every invoice) could reach
 * the limit on purpose. Limits end in a longer code instead. When even mail has
 * to stop for a while, a long code that still works must already be in the
 * mailbox; issueCode says how that is kept true.
 */
import type { Env } from './env';
import {
  type CodeKind,
  CODE_TTL_MINUTES,
  LONG_CODE_TTL_MINUTES,
  MAX_ATTEMPTS,
  MAX_CODES_PER_WINDOW,
  MAX_GUESSES_PER_SOURCE_HOUR,
  MAX_MISSES_PER_ADDRESS,
  MAX_UNUSED_CODES_PER_DAY,
  MISS_WINDOW_DAYS,
  daysBefore,
  expiryFrom,
  generateCode,
  generateLongCode,
  generateSessionToken,
  hashSecret,
  isoUtc,
  normalizeEmail,
  parseSubmittedCode,
  rateWindowStart,
  sessionExpiryFrom,
  timingSafeEqualHex,
} from './domain/otp';

const db = (env: Env) => env.DB;

/** The identity behind a break-glass session. Not an address, so no code can be sent to it. */
export const BREAK_GLASS_USER = '__break_glass__';

/** Which form a guess was made on. Each has its own budget. */
export type GuessScope = 'code' | 'token';

const hourOf = (now: Date) => Math.floor(now.getTime() / 3_600_000);

/**
 * Count one guess from a source, and say whether it may go ahead.
 *
 * The count comes back from the same statement that raised it, so simultaneous
 * guesses each see a different number.
 */
export async function claimSourceGuess(
  env: Env,
  scope: GuessScope,
  bucket: number,
  now: Date,
): Promise<boolean> {
  const hour = hourOf(now);
  const row = await db(env)
    .prepare(
      `INSERT INTO login_source_counters (scope, bucket, hour, n) VALUES (?, ?, ?, 1)
       ON CONFLICT (scope, bucket, hour) DO UPDATE SET n = n + 1
       RETURNING n`,
    )
    .bind(scope, bucket, hour)
    .first<{ n: number }>();
  const n = row?.n ?? Infinity;
  if (n === 1) {
    await db(env).prepare('DELETE FROM login_source_counters WHERE hour < ?').bind(hour).run();
  }
  return n <= MAX_GUESSES_PER_SOURCE_HOUR;
}

/**
 * Wrong guesses charged to an address. A code that signed somebody in spent one
 * of its attempts on being right, which is not a miss. Short codes only: long
 * ones never count attempts, so subtracting for them would hand guesses back.
 */
const MISSES = `(SELECT COALESCE(SUM(attempts - (redeemed_at IS NOT NULL)), 0)
                   FROM login_codes WHERE email = ?1 AND kind = 'short' AND created_at > ?2)`;

/**
 * Create a code for an address, or nothing if it has been sent enough lately.
 *
 * Returns the code to email. A SHORT code goes out in the ordinary case. A LONG
 * one goes out whenever a short one could be refused later or has been crowded
 * out:
 *
 *   - the address or the visitor's source is over its guess limit;
 *   - this is the LAST code before mail stops for a while, under either send
 *     limit. Anyone can use up the requests, and every short code they trigger
 *     is useless to the real user. A long code is not tied to the page that
 *     asked, so whoever triggered it, the person reading the mailbox can sign
 *     in with it.
 *
 * So nothing is ever refused without a working long code in the mailbox. Three
 * things keep that true, and each has a test: both send limits turn to long
 * codes ONE BEFORE they refuse; a long code outlives the window; and codes that
 * a sign-in cancelled no longer count towards the window, because they cannot
 * be used. Only the real user can sign in, so a stranger cannot use that last
 * one to get more mail sent, and it gives back no wrong guesses.
 *
 * Which kind, and whether to send at all, is decided inside the INSERT so that
 * simultaneous requests cannot all take the same slot.
 *
 * The caller has already checked that the address may sign in here.
 */
export async function issueCode(
  env: Env,
  request: { email: string; challenge: string; bucket: number },
  now: Date,
): Promise<{ kind: CodeKind; code: string } | null> {
  const short = generateCode();
  const long = generateLongCode();
  const row = await db(env)
    .prepare(
      `WITH recent AS (
         SELECT
           (SELECT COUNT(*) FROM login_codes
             WHERE email = ?1 AND created_at > ?3 AND consumed_at IS NULL) AS in_window,
           (SELECT COUNT(*) FROM login_codes
             WHERE email = ?1 AND created_at > ?4 AND redeemed_at IS NULL) AS unused_today,
           ${MISSES} AS misses,
           (SELECT COALESCE(SUM(n), 0) FROM login_source_counters
             WHERE scope = 'code' AND bucket = ?5 AND hour = ?6) AS source_guesses
       ), decision AS (
         SELECT in_window, unused_today,
                CASE WHEN in_window < ${MAX_CODES_PER_WINDOW - 1}
                      AND unused_today < ${MAX_UNUSED_CODES_PER_DAY - 1}
                      AND misses < ${MAX_MISSES_PER_ADDRESS}
                      AND source_guesses < ${MAX_GUESSES_PER_SOURCE_HOUR}
                     THEN 'short' ELSE 'long' END AS kind
           FROM recent
       )
       INSERT INTO login_codes (email, kind, code_hash, challenge_hash, created_at, expires_at)
       SELECT ?1, kind, CASE kind WHEN 'short' THEN ?7 ELSE ?8 END, ?9, ?10,
              CASE kind WHEN 'short' THEN ?11 ELSE ?12 END
         FROM decision
        WHERE in_window < ${MAX_CODES_PER_WINDOW}
          AND (unused_today < ${MAX_UNUSED_CODES_PER_DAY} OR in_window = 0)
       RETURNING kind`,
    )
    .bind(
      normalizeEmail(request.email),
      daysBefore(now, MISS_WINDOW_DAYS),
      rateWindowStart(now),
      daysBefore(now, 1),
      request.bucket,
      hourOf(now),
      await hashSecret(short),
      await hashSecret(long),
      await hashSecret(request.challenge),
      isoUtc(now),
      expiryFrom(now, CODE_TTL_MINUTES),
      expiryFrom(now, LONG_CODE_TTL_MINUTES),
    )
    .first<{ kind: CodeKind }>();
  if (!row) return null;
  return { kind: row.kind, code: row.kind === 'short' ? short : long };
}

/**
 * Redeem a submitted code, and on success mint a session.
 *
 * Returns the session token, or null. There is deliberately no reason: the
 * caller must give every failure the same answer, and a reason it never
 * receives is one it cannot leak.
 */
export async function redeemCode(
  env: Env,
  request: { email: string; challenge: string; submitted: string; bucket: number },
  now: Date,
): Promise<string | null> {
  const addr = normalizeEmail(request.email);
  const nowIso = isoUtc(now);
  const parsed = parseSubmittedCode(request.submitted);
  if (!parsed) return null;
  const submittedHash = await hashSecret(parsed.code);

  let id: number;
  if (parsed.kind === 'long') {
    // 80 random bits: nothing to count, and counting would only hand a stranger
    // a way to use up the count.
    const row = await db(env)
      .prepare(`SELECT id FROM login_codes WHERE email = ? AND kind = 'long' AND code_hash = ?`)
      .bind(addr, submittedHash)
      .first<{ id: number }>();
    if (!row) return null;
    id = row.id;
  } else {
    if (!(await claimSourceGuess(env, 'code', request.bucket, now))) return null;
    // Pay for the guess BEFORE learning whether it is right. The code's own cap
    // and the address's cap are both conditions of the same statement.
    const row = await db(env)
      .prepare(
        `UPDATE login_codes SET attempts = attempts + 1
          WHERE email = ?1 AND kind = 'short' AND challenge_hash = ?3
            AND consumed_at IS NULL AND expires_at > ?4
            AND attempts < ${MAX_ATTEMPTS}
            AND ${MISSES} < ${MAX_MISSES_PER_ADDRESS}
          RETURNING id, code_hash`,
      )
      .bind(addr, daysBefore(now, MISS_WINDOW_DAYS), await hashSecret(request.challenge), nowIso)
      .first<{ id: number; code_hash: string }>();
    if (!row || !timingSafeEqualHex(row.code_hash, submittedHash)) return null;
    id = row.id;
  }

  // Single use: two requests carrying the same correct code both get this far,
  // and only the one whose UPDATE changes a row goes on.
  const redeemed = await db(env)
    .prepare(
      `UPDATE login_codes SET consumed_at = ?1, redeemed_at = ?1
        WHERE id = ?2 AND consumed_at IS NULL AND expires_at > ?1`,
    )
    .bind(nowIso, id)
    .run();
  if ((redeemed.meta.changes ?? 0) === 0) return null;

  // Signed in, so no other code for this address has any business staying live.
  await db(env)
    .prepare('UPDATE login_codes SET consumed_at = ? WHERE email = ? AND consumed_at IS NULL')
    .bind(nowIso, addr)
    .run();

  return createSession(env, addr, now);
}

/** Mint a session and return the raw token. Only its hash is stored. */
export async function createSession(env: Env, email: string, now: Date): Promise<string> {
  const token = generateSessionToken();
  await storeSession(env, await hashSecret(token), normalizeEmail(email), now);
  return token;
}

/**
 * Mint a session for whoever presented the break-glass token.
 *
 * ACCESS_TOKEN is mixed into the stored hash, so rotating the secret ends every
 * break-glass session at once. That is the documented answer to a lost device.
 */
export async function createBreakGlassSession(env: Env, now: Date): Promise<string> {
  const token = generateSessionToken();
  await storeSession(env, await breakGlassHash(env, token), BREAK_GLASS_USER, now);
  return token;
}

const breakGlassHash = (env: Env, token: string) =>
  hashSecret(`break-glass:${env.ACCESS_TOKEN}:${token}`);

async function storeSession(env: Env, tokenHash: string, email: string, now: Date): Promise<void> {
  await db(env)
    .prepare('INSERT INTO sessions (token_hash, email, expires_at) VALUES (?, ?, ?)')
    .bind(tokenHash, email, sessionExpiryFrom(now))
    .run();
}

/** Who is behind a live session cookie, or null. */
export async function sessionEmail(env: Env, token: string, now: Date): Promise<string | null> {
  const row = await db(env)
    .prepare(
      `SELECT email FROM sessions
        WHERE token_hash IN (?, ?) AND revoked_at IS NULL AND expires_at > ?`,
    )
    .bind(await hashSecret(token), await breakGlassHash(env, token), isoUtc(now))
    .first<{ email: string }>();
  return row?.email ?? null;
}

export async function revokeSession(env: Env, token: string, now: Date): Promise<void> {
  await db(env)
    .prepare(
      'UPDATE sessions SET revoked_at = ? WHERE token_hash IN (?, ?) AND revoked_at IS NULL',
    )
    .bind(isoUtc(now), await hashSecret(token), await breakGlassHash(env, token))
    .run();
}
