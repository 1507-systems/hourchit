/**
 * One-time login codes: generation, hashing, and the rules about when a code
 * may still be redeemed.
 *
 * Pure and side-effect free on purpose. Everything here is the part that is
 * easy to get subtly wrong and expensive to discover in production, so it is
 * the part that gets unit tests rather than a hopeful integration check.
 */

/** How long a six digit code stays redeemable. */
export const CODE_TTL_MINUTES = 10;

/** Guesses allowed against a single short code before it is dead. */
export const MAX_ATTEMPTS = 5;

/** Codes a single address may request inside RATE_WINDOW_MINUTES. */
export const MAX_CODES_PER_WINDOW = 3;
export const RATE_WINDOW_MINUTES = 15;

/**
 * How long a long code stays redeemable.
 *
 * It MUST outlive the window above. Once the window is used up no mail is sent
 * until it passes, and the long code already in the mailbox is the only way in.
 * The extra minutes are for somebody refused at the very end of the window, who
 * still has to find that code and type it.
 */
export const LONG_CODE_TTL_MINUTES = RATE_WINDOW_MINUTES + 5;

/**
 * Unused codes an address may be sent in a day at that rate. Past this, mail
 * slows to one (long) code per window instead of stopping, because stopping
 * would let a stranger keep the real user out by asking on their behalf.
 */
export const MAX_UNUSED_CODES_PER_DAY = 10;

/**
 * Wrong guesses allowed per address, across every code, in MISS_WINDOW_DAYS.
 * At 20 a week against a million codes, a year of trying has about a 0.1%
 * chance. Nothing an attacker does resets it: not a new code, not a sign-in.
 */
export const MAX_MISSES_PER_ADDRESS = 20;
export const MISS_WINDOW_DAYS = 7;

/** Guesses one source may make per hour, counted separately for each form. */
export const MAX_GUESSES_PER_SOURCE_HOUR = 10;

/** Sources are counted in this many shared groups. See sourceBucket(). */
export const SOURCE_BUCKETS = 4096;

/** How long a session lasts once a code has been redeemed. */
export const SESSION_TTL_DAYS = 30;

const DIGITS = 6;

/**
 * A six digit code, uniformly distributed.
 *
 * The obvious `random % 1000000` is biased: 2^32 is not a multiple of 10^6, so
 * the low codes come up slightly more often than the high ones. The bias is
 * small but it is free to avoid, and "slightly more likely" is exactly the
 * property an attacker guessing codes wants. Values landing in the final
 * partial bucket are discarded and redrawn instead.
 */
export function generateCode(randomUint32: () => number = cryptoUint32): string {
  const limit = 10 ** DIGITS; // 1_000_000
  const ceiling = Math.floor(0xffffffff / limit) * limit;
  let n = randomUint32();
  while (n >= ceiling) n = randomUint32();
  return String(n % limit).padStart(DIGITS, '0');
}

function cryptoUint32(): number {
  const buf = new Uint32Array(1);
  crypto.getRandomValues(buf);
  return buf[0];
}

/** 32 symbols, without the I/1 and O/0 pairs people misread. */
const LONG_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const LONG_LENGTH = 16;

/**
 * A code too long to guess: 16 symbols of 5 bits each, 80 bits.
 *
 * 32 divides 256, so masking a random byte is already uniform.
 */
export function generateLongCode(): string {
  const buf = new Uint8Array(LONG_LENGTH);
  crypto.getRandomValues(buf);
  return [...buf].map((b) => LONG_ALPHABET[b & 31]).join('');
}

/** ABCDEFGHJKLMNPQR -> ABCD-EFGH-JKLM-NPQR, for reading and typing. */
export function formatLongCode(code: string): string {
  return (code.match(/.{4}/g) ?? []).join('-');
}

export type CodeKind = 'short' | 'long';

/**
 * What the visitor typed, in the form it is hashed in, or null when it cannot
 * be a code at all. Spaces, hyphens and case are not worth failing anyone over.
 */
export function parseSubmittedCode(raw: string): { kind: CodeKind; code: string } | null {
  const code = raw.replace(/[\s-]/g, '').toUpperCase();
  if (/^[0-9]{6}$/.test(code)) return { kind: 'short', code };
  if (/^[A-HJ-NP-Z2-9]{16}$/.test(code)) return { kind: 'long', code };
  return null;
}

/**
 * The network a request came from, as far as limits are concerned.
 *
 * IPv6 is counted by /48, the most one customer is normally handed. Counting by
 * /64 would give the holder of a single /48 65,536 sources: enough to use up
 * every shared group below and block the break-glass form for everybody.
 */
export function sourceNetwork(ip: string): string {
  if (!ip.includes(':')) return ip;
  const [head, tail] = ip.toLowerCase().split('::');
  const left = head ? head.split(':') : [];
  const right = tail ? tail.split(':') : [];
  const gap = tail === undefined ? 0 : Math.max(0, 8 - left.length - right.length);
  const groups = [...left, ...Array<string>(gap).fill('0'), ...right];
  return groups
    .slice(0, 3)
    .map((g) => g.replace(/^0+(?=.)/, ''))
    .join(':');
}

/**
 * The shared group a source is counted in.
 *
 * The privacy policy promises that no visitor's address is stored, so none is,
 * and neither is a hash of one (the IPv4 space is small enough to reverse a
 * hash by trying every address). Only a 12 bit group number reaches the
 * database: about a million IPv4 addresses share each one. Sharing a group with
 * a stranger costs a real user nothing worse than a longer code.
 *
 * Keyed, so an attacker cannot work out which addresses share a victim's group.
 */
export async function sourceBucket(ip: string, key: string): Promise<number> {
  const digest = await hashSecret(`source-bucket:${key}:${sourceNetwork(ip)}`);
  return parseInt(digest.slice(0, 8), 16) % SOURCE_BUCKETS;
}

/**
 * A session token. 32 bytes of randomness, hex encoded: far beyond guessing,
 * and safe to put in a cookie because only its hash is ever stored.
 */
export function generateSessionToken(): string {
  const buf = new Uint8Array(32);
  crypto.getRandomValues(buf);
  return [...buf].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * SHA-256, hex. Used for codes and session tokens alike.
 *
 * NOT a password hash, and deliberately not one: these are high-entropy values
 * that live for minutes (or thirty days), so there is nothing for bcrypt-style
 * work factors to protect against, and a slow hash on every request would be a
 * denial-of-service surface rather than a defence.
 */
export async function hashSecret(value: string): Promise<string> {
  const bytes = new TextEncoder().encode(value);
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** Normalize an address for comparison and storage. */
export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

/**
 * Whether `candidate` is allowed to receive a login code.
 *
 * An allowlist, not a lookup: a code must only ever be deliverable to an
 * address the tenant configured. Without this, anyone could make the app send
 * mail to any address in the world, which is both an account takeover vector
 * and a way to get the sending domain blacklisted.
 */
export function isAllowedLogin(candidate: string, allowed: string[]): boolean {
  const c = normalizeEmail(candidate);
  return allowed.some((a) => normalizeEmail(a) === c);
}

/**
 * Compare two hex digests without leaking where they diverge.
 *
 * Both inputs here are SHA-256 output rather than user text, so this is belt
 * and braces, but a comparison that short-circuits is the kind of thing that
 * gets copied to somewhere it does matter.
 */
export function timingSafeEqualHex(a: string, b: string): boolean {
  let diff = a.length ^ b.length;
  const len = Math.max(a.length, b.length);
  for (let i = 0; i < len; i++) {
    diff |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  }
  return diff === 0;
}

/** ISO-8601 in the same shape SQLite's datetime('now') produces. */
export function isoUtc(d: Date): string {
  return d.toISOString().replace('T', ' ').slice(0, 19);
}

export function expiryFrom(now: Date, minutes: number): string {
  return isoUtc(new Date(now.getTime() + minutes * 60_000));
}

export function sessionExpiryFrom(now: Date, days = SESSION_TTL_DAYS): string {
  return isoUtc(new Date(now.getTime() + days * 24 * 60 * 60_000));
}

export function rateWindowStart(now: Date, minutes = RATE_WINDOW_MINUTES): string {
  return isoUtc(new Date(now.getTime() - minutes * 60_000));
}

export function daysBefore(now: Date, days: number): string {
  return rateWindowStart(now, days * 24 * 60);
}
