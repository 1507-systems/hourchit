/**
 * Sender-authentication verdict for inbound mail.
 *
 * Pure. The ONLY trusted source is the Authentication-Results header that
 * Cloudflare Email Routing stamps (authserv-id `mx.cloudflare.net`). Anything
 * else in the message, including a sender-written Authentication-Results that
 * claims the same server id, is untrusted input.
 *
 * The trust rule is deliberately strict, because a missing verdict only costs
 * a "flagged" label while a wrongly trusted one costs a spoof:
 *  - the TOPMOST Authentication-Results header must be the Cloudflare one (a
 *    receiving server prepends its own, so a forged copy sits below it);
 *  - headers below the topmost one are ignored entirely, even if they name the
 *    same server id.
 */

export type AuthResult = string; // pass | fail | softfail | neutral | none | temperror | permerror | ...

export interface AuthVerdict {
  /** False when no trustworthy stamp was found. */
  present: boolean;
  dmarc: AuthResult | null;
  /** The domain the dmarc clause says it judged (header.from), lowercased. */
  dmarcFrom: string | null;
  spf: AuthResult | null;
  /** Aggregate over all DKIM signatures: 'pass' if any passed. */
  dkim: AuthResult | null;
}

export type AuthStatus = 'pass' | 'unverified';
export type AuthDecision = { action: 'reject' } | { action: 'accept'; status: AuthStatus };
export type AuthPolicy = 'reject' | 'flag';

export const TRUSTED_AUTHSERV_ID = 'mx.cloudflare.net';

export const NO_VERDICT: AuthVerdict = { present: false, dmarc: null, dmarcFrom: null, spf: null, dkim: null };

interface HeaderLike {
  key: string;
  value: string;
}

/** Remove RFC 5322 comments, e.g. "spf=fail (sender not permitted)". */
function stripComments(v: string): string {
  let out = '';
  let depth = 0;
  for (const ch of v) {
    if (ch === '(') depth += 1;
    else if (ch === ')') depth = Math.max(0, depth - 1);
    else if (depth === 0) out += ch;
  }
  return out;
}

export function parseVerdict(headers: readonly HeaderLike[]): AuthVerdict {
  const ar = headers.filter((h) => h.key.toLowerCase() === 'authentication-results');
  if (ar.length === 0) return NO_VERDICT;

  const idOf = (v: string) => stripComments(v).split(';')[0].trim().toLowerCase();
  // Topmost only: the receiver adds its own header on top; anything below it
  // was written by the sender or an earlier hop and is ignored, even if it
  // names the same server id.
  if (idOf(ar[0].value) !== TRUSTED_AUTHSERV_ID) return NO_VERDICT;
  const clauses = stripComments(ar[0].value).split(';').slice(1);
  let dmarc: string | null = null;
  let dmarcFrom: string | null = null;
  let spf: string | null = null;
  const dkim: string[] = [];
  for (const clause of clauses) {
    const m = clause.trim().match(/^(dmarc|spf|dkim)\s*=\s*([a-z]+)/i);
    if (!m) continue;
    const method = m[1].toLowerCase();
    const result = m[2].toLowerCase();
    if (method === 'dmarc' && dmarc === null) {
      dmarc = result;
      const hf = clause.match(/header\.from\s*=\s*"?([^\s";]+)/i);
      dmarcFrom = hf ? hf[1].toLowerCase().replace(/\.$/, '') : null;
    }
    else if (method === 'spf' && spf === null) spf = result;
    else if (method === 'dkim') dkim.push(result);
  }
  const dkimAgg = dkim.length === 0 ? null : dkim.includes('pass') ? 'pass' : dkim[0];
  return { present: true, dmarc, dmarcFrom, spf, dkim: dkimAgg };
}

/** True only for a CLEAR failure. Anything doubtful is not a failure. */
export function clearlyFails(v: AuthVerdict): boolean {
  if (!v.present) return false;
  if (v.dmarc === 'fail') return true;
  const noDmarcPolicy = v.dmarc === null || v.dmarc === 'none';
  return noDmarcPolicy && v.spf === 'fail' && v.dkim === 'fail';
}

/**
 * Domain of the From address, but only when the message has exactly one From
 * header holding exactly one address; otherwise null. Several From headers or
 * several addresses make DMARC evaluators disagree about which domain they
 * judged (RFC 7489 6.6.1), so such a message can never be verified.
 * `parsedFrom` is the address the message will be attributed to.
 */
export function singleFromDomain(
  headers: readonly HeaderLike[],
  parsedFrom: string | undefined,
): string | null {
  const froms = headers.filter((h) => h.key.toLowerCase() === 'from');
  if (froms.length !== 1 || !parsedFrom) return null;
  // Drop quoted strings and comments, then a single address has one '@'. A
  // group or a list has more; any doubt counts as "several".
  const bare = stripComments(froms[0].value.replace(/"(?:[^"\\]|\\.)*"/g, ''));
  if (bare.split('@').length !== 2) return null;
  const at = parsedFrom.lastIndexOf('@');
  if (at < 0) return null;
  const domain = parsedFrom.slice(at + 1).trim().toLowerCase().replace(/\.$/, '');
  return domain || null;
}

export function authenticated(v: AuthVerdict, fromDomain: string | null): boolean {
  if (!v.present) return false;
  // Only a DMARC pass proves the result is aligned with the From domain. A bare
  // SPF or DKIM pass may be for an unrelated domain the sender controls. The
  // pass must also be about the very domain of the address we attribute to.
  return v.dmarc === 'pass' && fromDomain !== null && v.dmarcFrom === fromDomain;
}

export function decide(v: AuthVerdict, policy: AuthPolicy, fromDomain: string | null): AuthDecision {
  if (policy === 'reject' && clearlyFails(v)) return { action: 'reject' };
  return { action: 'accept', status: authenticated(v, fromDomain) ? 'pass' : 'unverified' };
}

/**
 * Unknown or missing values mean the default, which is flag (store, marked
 * unverified). Rejecting is opt-in per tenant, because the missing-header case
 * is not yet proven on real mail.
 */
export function parsePolicy(value: string | undefined): AuthPolicy {
  return value?.trim().toLowerCase() === 'reject' ? 'reject' : 'flag';
}

/**
 * The configured mailbox allowlist, or null when none is configured (any
 * mailbox on the tenant domain is accepted, which was the behaviour before
 * this setting existed). Comma separated local parts, case-insensitive.
 */
export function parseMailboxes(value: string | undefined): string[] | null {
  if (value === undefined) return null;
  const list = value
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter((s) => s.length > 0);
  // A set-but-empty value is a misconfiguration; accepting everything would
  // silently widen it, so treat it as "no mailbox accepted".
  return list;
}
