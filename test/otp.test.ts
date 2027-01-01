import { describe, it, expect } from 'vitest';
import {
  CODE_TTL_MINUTES,
  LONG_CODE_TTL_MINUTES,
  RATE_WINDOW_MINUTES,
  SOURCE_BUCKETS,
  expiryFrom,
  formatLongCode,
  generateCode,
  generateLongCode,
  generateSessionToken,
  hashSecret,
  isAllowedLogin,
  isoUtc,
  normalizeEmail,
  parseSubmittedCode,
  rateWindowStart,
  sourceBucket,
  sourceNetwork,
  timingSafeEqualHex,
} from '../src/domain/otp';

describe('code generation', () => {
  it('is always six digits, zero padded', () => {
    for (let i = 0; i < 200; i++) {
      expect(generateCode()).toMatch(/^\d{6}$/);
    }
  });

  it('pads a small draw rather than emitting a short code', () => {
    // A code of "7" would still verify, but it is a 1-in-10 guess rather than
    // 1-in-a-million, and it looks like a bug to whoever receives it.
    expect(generateCode(() => 7)).toBe('000007');
  });

  it('rejects draws in the biased tail instead of taking them modulo', () => {
    // 0xffffffff sits in the final partial bucket. Taking it % 1e6 would be
    // legal but skews low codes; the generator must redraw instead.
    const draws = [0xffffffff, 0xfffffff0, 42];
    let i = 0;
    expect(generateCode(() => draws[i++])).toBe('000042');
    expect(i).toBe(3); // both biased draws were discarded
  });

  it('produces session tokens long enough not to be guessed', () => {
    const t = generateSessionToken();
    expect(t).toMatch(/^[0-9a-f]{64}$/);
    expect(generateSessionToken()).not.toBe(t);
  });
});

describe('hashing', () => {
  it('never returns the input', async () => {
    expect(await hashSecret('123456')).not.toContain('123456');
  });

  it('is stable and distinct', async () => {
    expect(await hashSecret('123456')).toBe(await hashSecret('123456'));
    expect(await hashSecret('123456')).not.toBe(await hashSecret('123457'));
  });
});

describe('timingSafeEqualHex', () => {
  it('matches identical strings and rejects everything else', () => {
    expect(timingSafeEqualHex('abc', 'abc')).toBe(true);
    expect(timingSafeEqualHex('abc', 'abd')).toBe(false);
    expect(timingSafeEqualHex('abc', 'ab')).toBe(false);
    expect(timingSafeEqualHex('', '')).toBe(true);
  });
});

describe('login allowlist', () => {
  it('is case and whitespace insensitive', () => {
    expect(isAllowedLogin('  Owner@Example.Invalid ', ['owner@example.invalid'])).toBe(true);
  });

  it('refuses an address that is not configured', () => {
    // The whole point: without this, the login form is a way to make the app
    // send mail to anyone in the world.
    expect(isAllowedLogin('attacker@example.com', ['owner@example.invalid'])).toBe(false);
  });

  it('refuses a near miss rather than matching loosely', () => {
    expect(isAllowedLogin('owner@example.invalid.evil.com', ['owner@example.invalid'])).toBe(false);
    expect(isAllowedLogin('owner@example.invali', ['owner@example.invalid'])).toBe(false);
  });

  it('normalizes both sides', () => {
    expect(normalizeEmail(' A@B.COM ')).toBe('a@b.com');
  });
});

describe('long codes', () => {
  it('are 16 unambiguous symbols and never repeat', () => {
    const codes = Array.from({ length: 200 }, () => generateLongCode());
    for (const code of codes) expect(code).toMatch(/^[A-HJ-NP-Z2-9]{16}$/);
    expect(new Set(codes).size).toBe(200);
  });

  it('read back the way they were printed, or however they were typed', () => {
    const code = generateLongCode();
    for (const typed of [formatLongCode(code), code.toLowerCase(), ` ${formatLongCode(code).replace(/-/g, ' ')}\n`]) {
      expect(parseSubmittedCode(typed)).toEqual({ kind: 'long', code });
    }
  });
});

describe('parseSubmittedCode', () => {
  it('knows a six digit code', () => {
    expect(parseSubmittedCode(' 012 345 ')).toEqual({ kind: 'short', code: '012345' });
  });

  it('refuses anything else', () => {
    for (const raw of ['', '12345', '1234567', 'abcdef', '１２３４５６', 'A'.repeat(15), 'O'.repeat(16)]) {
      expect(parseSubmittedCode(raw)).toBeNull();
    }
  });
});

describe('sources', () => {
  it('counts IPv4 addresses singly and IPv6 by /48', () => {
    expect(sourceNetwork('203.0.113.7')).toBe('203.0.113.7');
    expect(sourceNetwork('2001:db8:1:2::5')).toBe('2001:db8:1');
    expect(sourceNetwork('2001:0DB8:0001:0002:aaaa:bbbb:cccc:dddd')).toBe('2001:db8:1');
    expect(sourceNetwork('2001:db8::1')).toBe('2001:db8:0');
    expect(sourceNetwork('::1')).toBe('0:0:0');
  });

  it('folds into a small keyed group', async () => {
    const a = await sourceBucket('203.0.113.7', 'k1');
    expect(a).toBe(await sourceBucket('203.0.113.7', 'k1'));
    expect(a).toBeGreaterThanOrEqual(0);
    expect(a).toBeLessThan(SOURCE_BUCKETS);
    const under = async (key: string) =>
      Promise.all(Array.from({ length: 8 }, (_, i) => sourceBucket(`203.0.113.${i}`, key)));
    expect(await under('k1')).not.toEqual(await under('k2'));
  });
});

describe('time helpers', () => {
  it('formats to the shape SQLite datetime() produces, so string compares work', () => {
    expect(isoUtc(new Date('2026-07-30T12:00:00.000Z'))).toBe('2026-07-30 12:00:00');
  });

  it('expires a code TTL minutes out', () => {
    const now = new Date('2026-07-30T12:00:00.000Z');
    expect(expiryFrom(now, CODE_TTL_MINUTES)).toBe('2026-07-30 12:10:00');
    expect(expiryFrom(now, LONG_CODE_TTL_MINUTES)).toBe('2026-07-30 12:20:00');
  });

  it('keeps a long code alive for longer than mail can be refused', () => {
    expect(LONG_CODE_TTL_MINUTES).toBeGreaterThanOrEqual(RATE_WINDOW_MINUTES);
  });

  it('looks backwards for the rate window', () => {
    expect(rateWindowStart(new Date('2026-07-30T12:00:00.000Z'))).toBe('2026-07-30 11:45:00');
  });

  it('orders lexically the same way it orders chronologically', () => {
    // The whole scheme relies on this: expiry is compared with `>=` on strings.
    const a = isoUtc(new Date('2026-07-30T12:00:00Z'));
    const b = isoUtc(new Date('2026-07-30T12:00:01Z'));
    expect(a < b).toBe(true);
  });
});
