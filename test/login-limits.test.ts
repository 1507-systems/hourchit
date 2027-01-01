/**
 * Guessing limits on the sign-in flow, driven through the real routes and the
 * real SQL. Nothing here calls an internal function, so the tests describe what
 * somebody on the internet can and cannot do.
 */
import { describe, expect, it, vi, afterEach } from 'vitest';
import { app } from '../src/index';
import { sqliteEnv } from './helpers/sqlite-env';

const OWNER = 'billing@example.com'; // profiles/core.json
const LONG_CODE = /\b[A-Z2-9]{4}(?:-[A-Z2-9]{4}){3}\b/;

function setup() {
  const d = sqliteEnv();
  const mail: Array<{ to: string; subject: string; text: string }> = [];
  Object.assign(d.env, {
    EMAIL: { send: async (m: any) => void mail.push(m) },
    LOGIN_MAIL_FROM: 'noreply@hourchit.example',
  });

  const post = (path: string, fields: Record<string, string>, ip: string) =>
    app.request(
      path,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/x-www-form-urlencoded',
          'cf-connecting-ip': ip,
        },
        body: new URLSearchParams(fields).toString(),
      },
      d.env,
    );

  /** Ask for a code the way a browser does, keeping the page's hidden field. */
  async function ask(ip: string, email = OWNER) {
    const before = mail.length;
    const res = await post('/login', { email }, ip);
    const html = await res.text();
    const challenge = /name="challenge" value="([^"]*)"/.exec(html)?.[1] ?? '';
    const sent = mail.slice(before)[0];
    return {
      html,
      status: res.status,
      challenge,
      sent,
      short: sent ? (/\b\d{6}\b/.exec(sent.subject)?.[0] ?? null) : null,
      long: sent ? (LONG_CODE.exec(sent.subject)?.[0] ?? null) : null,
    };
  }

  const verify = (ip: string, challenge: string, code: string, email = OWNER) =>
    post('/login/verify', { email, challenge, code }, ip);

  return { ...d, mail, ask, verify, post };
}

const signedIn = (res: Response) => res.status === 302 && res.headers.get('location') === '/';
/** A six digit code guaranteed not to be the right one. */
const wrong = (code: string, i = 1) => String((Number(code) + i) % 1_000_000).padStart(6, '0');
const ip = (n: number) => `198.51.100.${n}`;

afterEach(() => vi.useRealTimers());

describe('ordinary sign-in', () => {
  it('accepts the emailed code once, in the browser that asked', async () => {
    const s = setup();
    const a = await s.ask(ip(1));
    const res = await s.verify(ip(1), a.challenge, a.short!);
    expect(signedIn(res)).toBe(true);
    expect(res.headers.get('set-cookie')).toMatch(/hourchit_session=[0-9a-f]{64}/);
    expect(signedIn(await s.verify(ip(1), a.challenge, a.short!))).toBe(false);
  });

  it('keeps what iOS needs to offer the code above the keyboard', async () => {
    const s = setup();
    const a = await s.ask(ip(1));
    expect(a.sent.subject).toMatch(/^\d{6} is your /);
    expect(a.html).toContain('autocomplete="one-time-code"');
    expect(a.html).toContain('inputmode="numeric"');
    expect(a.html).toContain('pattern="[0-9]{6}"');
  });

  it('refuses an expired code', async () => {
    const s = setup();
    vi.useFakeTimers({ now: new Date('2027-01-01T12:00:00Z'), toFake: ['Date'] });
    const a = await s.ask(ip(1));
    vi.setSystemTime(new Date('2027-01-01T12:10:00Z'));
    expect(signedIn(await s.verify(ip(1), a.challenge, a.short!))).toBe(false);
  });

  it('kills every other outstanding code for the address on success', async () => {
    const s = setup();
    const a = await s.ask(ip(1));
    const b = await s.ask(ip(1));
    expect(signedIn(await s.verify(ip(1), b.challenge, b.short!))).toBe(true);
    expect(signedIn(await s.verify(ip(1), a.challenge, a.short!))).toBe(false);
  });

  it('lets only one of two simultaneous correct submissions in', async () => {
    const s = setup();
    const a = await s.ask(ip(1));
    const results = await Promise.all([1, 2, 3].map(() => s.verify(ip(1), a.challenge, a.short!)));
    expect(results.filter(signedIn)).toHaveLength(1);
  });
});

describe('guess limit per code', () => {
  it('holds when 20 wrong guesses arrive at the same moment', async () => {
    const s = setup();
    const a = await s.ask(ip(1));
    await Promise.all(
      Array.from({ length: 20 }, (_, i) =>
        // A different source each time, so this is the per-code cap alone.
        s.verify(ip(10 + i), a.challenge, wrong(a.short!, i + 1)),
      ),
    );
    const row = s.sql.prepare('SELECT attempts FROM login_codes').get() as { attempts: number };
    expect(row.attempts).toBe(5);
    // Spent: even the right code is refused now.
    expect(signedIn(await s.verify(ip(1), a.challenge, a.short!))).toBe(false);
  });

  it('never compares more than five of a simultaneous burst', async () => {
    const s = setup();
    const a = await s.ask(ip(1));
    // Nineteen wrong guesses queued ahead of the right one.
    const burst = [...Array.from({ length: 19 }, (_, i) => wrong(a.short!, i + 1)), a.short!];
    const results = await Promise.all(
      burst.map((code, i) => s.verify(ip(10 + i), a.challenge, code)),
    );
    expect(results.some(signedIn)).toBe(false);
  });
});

describe('guess limit per account', () => {
  it('is not reset by asking for new codes, from any number of sources', async () => {
    const s = setup();
    vi.useFakeTimers({ now: new Date('2027-01-01T00:00:00Z'), toFake: ['Date'] });
    let n = 1;
    // Two days of asking again every 15 minutes and guessing until refused.
    for (let round = 0; round < 192; round++) {
      vi.setSystemTime(new Date(Date.UTC(2027, 0, 1, 0, round * 15 + 1)));
      for (let k = 0; k < 3; k++) {
        const a = await s.ask(ip(n++ % 250));
        if (!a.short) continue;
        for (let g = 1; g <= 6; g++) await s.verify(ip(n++ % 250), a.challenge, wrong(a.short, g));
      }
    }
    const compared = (s.sql.prepare('SELECT SUM(attempts) AS n FROM login_codes').get() as { n: number }).n;
    expect(compared).toBe(20);
  }, 30_000);

  it('holds when codes issued in parallel are guessed in parallel', async () => {
    const s = setup();
    vi.useFakeTimers({ now: new Date('2027-01-01T00:00:00Z'), toFake: ['Date'] });
    for (let round = 0; round < 6; round++) {
      vi.setSystemTime(new Date(Date.UTC(2027, 0, 1, 0, round * 15 + 1)));
      const asked = (await Promise.all([1, 2, 3].map((i) => s.ask(ip(round * 10 + i))))).filter(
        (a) => a.challenge,
      );
      await Promise.all(
        asked.flatMap((a, i) =>
          Array.from({ length: 10 }, (_, g) =>
            s.verify(ip(60 + ((round * 30 + i * 10 + g) % 180)), a.challenge, String(g).padStart(6, '0')),
          ),
        ),
      );
    }
    const { n } = s.sql.prepare('SELECT SUM(attempts) AS n FROM login_codes').get() as { n: number };
    expect(n).toBeLessThanOrEqual(20);
  });
});

describe('guess limit per source', () => {
  it('stops one source after ten guesses an hour, even in parallel', async () => {
    const s = setup();
    const codes = [await s.ask(ip(1)), await s.ask(ip(2))];
    await Promise.all(
      codes.flatMap((a) =>
        Array.from({ length: 10 }, (_, i) => s.verify(ip(9), 'f'.repeat(64), wrong(a.short!, i + 1))),
      ),
    );
    // The source has spent its budget on a made-up challenge, so a right code
    // from it is refused too...
    expect(signedIn(await s.verify(ip(9), codes[0].challenge, codes[0].short!))).toBe(false);
    // ...while everybody else is unaffected.
    expect(signedIn(await s.verify(ip(1), codes[0].challenge, codes[0].short!))).toBe(true);
  });

  it('treats one IPv6 /48 as one source', async () => {
    const s = setup();
    const a = await s.ask(ip(1));
    for (let i = 1; i <= 10; i++) await s.verify(`2001:db8:1:${i}::1`, 'f'.repeat(64), '000000');
    expect(signedIn(await s.verify('2001:db8:1:ffff::1', a.challenge, a.short!))).toBe(false);
    expect(signedIn(await s.verify('2001:db8:2::1', a.challenge, a.short!))).toBe(true);
  });

  it('never writes an address, or a hash of one, to the database', async () => {
    const s = setup();
    const a = await s.ask('203.0.113.77');
    await s.verify('203.0.113.77', a.challenge, wrong(a.short!));
    const rows = s.sql.prepare('SELECT * FROM login_source_counters').all() as any[];
    expect(rows).toHaveLength(1);
    expect(Object.keys(rows[0]).sort()).toEqual(['bucket', 'hour', 'n', 'scope']);
    // One of 4096 shared groups: far too coarse to point back at anybody.
    expect(rows[0].bucket).toBeGreaterThanOrEqual(0);
    expect(rows[0].bucket).toBeLessThan(4096);
  });
});

describe('a stranger cannot lock out the real user', () => {
  it('asking for codes does not cancel the code the user is waiting for', async () => {
    const s = setup();
    const mine = await s.ask(ip(1));
    await s.ask(ip(66));
    await s.ask(ip(66));
    expect(signedIn(await s.verify(ip(1), mine.challenge, mine.short!))).toBe(true);
  });

  it('cannot spend the attempts on a code somebody else asked for', async () => {
    const s = setup();
    const mine = await s.ask(ip(1));
    const theirs = await s.ask(ip(66));
    for (let i = 1; i <= 8; i++) {
      await s.verify(ip(66), theirs.challenge, wrong(mine.short!, i));
      await s.verify(ip(66), '', wrong(mine.short!, i));
    }
    expect(signedIn(await s.verify(ip(1), mine.challenge, mine.short!))).toBe(true);
  });

  it('a code only works in the browser that asked for it', async () => {
    const s = setup();
    const mine = await s.ask(ip(1));
    const theirs = await s.ask(ip(66));
    expect(signedIn(await s.verify(ip(66), theirs.challenge, mine.short!))).toBe(false);
    expect(signedIn(await s.verify(ip(66), '', mine.short!))).toBe(false);
  });

  it('a spent account budget means a longer code, not a refusal', async () => {
    const s = setup();
    vi.useFakeTimers({ now: new Date('2027-01-01T00:00:00Z'), toFake: ['Date'] });
    for (let round = 0; round < 4; round++) {
      vi.setSystemTime(new Date(Date.UTC(2027, 0, 1, 0, round * 20)));
      const a = await s.ask(ip(66));
      for (let g = 1; g <= 5; g++) await s.verify(ip(70 + g), a.challenge, wrong(a.short!, g));
    }
    vi.setSystemTime(new Date('2027-01-01T02:00:00Z'));
    const mine = await s.ask(ip(1));
    expect(mine.short).toBeNull();
    expect(mine.long).toMatch(LONG_CODE);
    // Typed back in lower case with spaces, as people do.
    const typed = ` ${mine.long!.toLowerCase().replace(/-/g, ' ')} `;
    expect(signedIn(await s.verify(ip(1), mine.challenge, typed))).toBe(true);
    // Still single use.
    expect(signedIn(await s.verify(ip(1), mine.challenge, mine.long!))).toBe(false);
  });

  it('using up every request still leaves a code in the mailbox that works', async () => {
    const s = setup();
    const theirs = await Promise.all([s.ask(ip(66)), s.ask(ip(67)), s.ask(ip(68))]);
    expect(s.mail).toHaveLength(3);
    const mine = await s.ask(ip(1));
    expect(mine.sent).toBeUndefined();
    // The last request in a window is always answered with a long code, which
    // works from any sign-in page.
    const usable = s.mail.map((m) => LONG_CODE.exec(m.subject)?.[0]).filter(Boolean);
    expect(usable).toHaveLength(1);
    expect(theirs.filter((t) => t.status === 200)).toHaveLength(3);
    expect(signedIn(await s.verify(ip(1), mine.challenge, usable[0]!))).toBe(true);
  });

  it('a user whose own network is over its guess limit gets a long code', async () => {
    const s = setup();
    for (let i = 0; i < 12; i++) await s.verify(ip(5), 'f'.repeat(64), '000000');
    const mine = await s.ask(ip(5));
    expect(mine.long).toMatch(LONG_CODE);
    expect(signedIn(await s.verify(ip(5), mine.challenge, mine.long!))).toBe(true);
  });

  it('slows mail to one every 15 minutes after ten unused codes in a day', async () => {
    const s = setup();
    vi.useFakeTimers({ now: new Date('2027-01-01T00:00:00Z'), toFake: ['Date'] });
    for (let round = 0; round < 8; round++) {
      vi.setSystemTime(new Date(Date.UTC(2027, 0, 1, 0, round * 16)));
      for (let k = 0; k < 4; k++) await s.ask(ip(60 + k));
    }
    // Windows 1-3: three each. Window 4: one more reaches ten. 5-8: one each.
    expect(s.mail).toHaveLength(14);
    // From the tenth on, because that is the one that stops mail for a while.
    expect(s.mail.slice(9).every((m) => LONG_CODE.test(m.subject))).toBe(true);
  });
});

describe('whenever mail is refused, a working long code is already in the mailbox', () => {
  const T0 = Date.UTC(2027, 0, 1);
  const at = (minutes: number) => vi.setSystemTime(new Date(T0 + minutes * 60_000));
  const clock = () => vi.useFakeTimers({ now: new Date(T0), toFake: ['Date'] });

  /** What the owner does: ask, then try whatever the mailbox holds, newest first. */
  async function ownerSignsIn(s: ReturnType<typeof setup>): Promise<boolean> {
    const mine = await s.ask(ip(1));
    if (mine.short) return signedIn(await s.verify(ip(1), mine.challenge, mine.short));
    const longs = s.mail.map((m) => LONG_CODE.exec(m.subject)?.[0]).filter(Boolean).reverse();
    for (const code of longs.slice(0, 3)) {
      if (signedIn(await s.verify(ip(1), mine.challenge, code!))) return true;
    }
    return false;
  }

  it.each([0, 1, 5, 9, 10, 11, 12, 13, 14, 15, 16])(
    'after a stranger uses up the window: owner at minute %i',
    async (minute) => {
      const s = setup();
      clock();
      for (let k = 0; k < 3; k++) await s.ask(ip(60 + k));
      at(minute);
      expect(await ownerSignsIn(s)).toBe(true);
    },
  );

  it.each([0, 1, 5, 9, 10, 11, 14, 15])(
    'after a stranger causes the tenth unused code of the day: owner %i minutes later',
    async (minute) => {
      const s = setup();
      clock();
      for (const start of [0, 16, 32]) {
        at(start);
        for (let k = 0; k < 3; k++) await s.ask(ip(60 + k));
      }
      at(48);
      await s.ask(ip(66));
      expect(s.mail).toHaveLength(10);
      at(48 + minute);
      expect(await ownerSignsIn(s)).toBe(true);
    },
  );

  it('when the stranger repeats it every 15 minutes, at every retry', async () => {
    for (let retry = 0; retry < 12; retry++) {
      const s = setup();
      clock();
      for (let round = 0; round <= retry; round++) {
        at(round * 15);
        for (let k = 0; k < 3; k++) await s.ask(ip(60 + k));
      }
      at(retry * 15 + 11);
      expect(await ownerSignsIn(s), `retry ${retry}`).toBe(true);
    }
  });

  it('on a second device, after a sign-in cancelled the codes in the window', async () => {
    const s = setup();
    clock();
    for (let k = 0; k < 3; k++) await s.ask(ip(60 + k));
    at(1);
    expect(await ownerSignsIn(s)).toBe(true);
    at(2);
    expect(await ownerSignsIn(s)).toBe(true);
  });

  it('under three days of random requests and sign-ins, with time left to type it', async () => {
    // Seeded, so a failure repeats.
    let seed = 20270101;
    const random = () => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed / 2 ** 32;
    };
    const s = setup();
    clock();
    let refused = 0;
    for (let seconds = 0; seconds < 3 * 86_400; seconds += Math.floor(random() ** 3 * 2400)) {
      at(seconds / 60);
      if (random() < 0.05) {
        expect(await ownerSignsIn(s), `owner at ${seconds}s`).toBe(true);
        continue;
      }
      if ((await s.ask(ip(66))).sent) continue;
      refused++;
      const inFiveMinutes = new Date(T0 + (seconds + 299) * 1000);
      const { n } = s.sql
        .prepare(
          `SELECT COUNT(*) AS n FROM login_codes
            WHERE kind = 'long' AND consumed_at IS NULL AND expires_at > ?`,
        )
        .get(inFiveMinutes.toISOString().replace('T', ' ').slice(0, 19)) as { n: number };
      expect(n, `refused at ${seconds}s`).toBeGreaterThan(0);
    }
    expect(refused).toBeGreaterThan(50);
  }, 30_000);

  it('says how long each kind lasts, in the email and on the page', async () => {
    const s = setup();
    const first = await s.ask(ip(1));
    expect(first.sent.text).toContain('expires in 10 minutes');
    await s.ask(ip(1));
    const last = await s.ask(ip(1));
    expect(last.sent.text).toContain('expires in 20 minutes');
    // One page for everybody, so it has to cover both.
    expect(last.html).toMatch(/within 10\s+minutes/);
    expect(last.html).toMatch(/last\s+20 minutes/);
  });
});

describe('a real sign-in', () => {
  it('gives back no guesses, whichever kind of code it used', async () => {
    const s = setup();
    vi.useFakeTimers({ now: new Date('2027-01-01T00:00:00Z'), toFake: ['Date'] });
    const a = await s.ask(ip(1));
    await s.verify(ip(1), a.challenge, wrong(a.short!));
    expect(signedIn(await s.verify(ip(1), a.challenge, a.short!))).toBe(true);
    const spent = await s.ask(ip(2));
    for (let i = 1; i <= 5; i++) await s.verify(ip(2), spent.challenge, wrong(spent.short!, i));
    // The third request since that sign-in is the one answered with a long code.
    await s.ask(ip(3));
    const long = await s.ask(ip(3));
    expect(signedIn(await s.verify(ip(3), long.challenge, long.long!))).toBe(true);

    // 6 misses so far, so 14 more and no others, however codes are collected.
    for (let round = 1; round <= 8; round++) {
      vi.setSystemTime(new Date(Date.UTC(2027, 0, 1, round)));
      const b = await s.ask(ip(10 + round));
      if (!b.short) break;
      for (let i = 1; i <= 5; i++) await s.verify(ip(40 + round), b.challenge, wrong(b.short, i));
    }
    const left = (s.sql.prepare('SELECT SUM(attempts) AS n FROM login_codes').get() as { n: number }).n;
    expect(left).toBe(21); // 20 misses and the one right answer
  });
});

describe('answers give nothing away', () => {
  const strip = (html: string) =>
    html.replace(/name="challenge" value="[^"]*"/g, 'name="challenge"').replaceAll(OWNER, 'X').replaceAll('stranger@example.com', 'X');

  it('asking looks the same for a known, unknown and throttled address', async () => {
    const s = setup();
    const known = await s.ask(ip(1));
    const unknown = await s.ask(ip(1), 'stranger@example.com');
    expect(unknown.challenge).toMatch(/^[0-9a-f]{64}$/);
    expect(strip(unknown.html)).toBe(strip(known.html));
    await s.ask(ip(1));
    await s.ask(ip(1));
    const throttled = await s.ask(ip(1));
    expect(throttled.sent).toBeUndefined();
    expect(strip(throttled.html)).toBe(strip(known.html));
    expect(s.mail.every((m) => m.to === OWNER)).toBe(true);
  });

  it('every kind of wrong code gets the same page', async () => {
    const s = setup();
    vi.useFakeTimers({ now: new Date('2027-01-01T12:00:00Z'), toFake: ['Date'] });
    const a = await s.ask(ip(1));
    const page = async (r: Response | Promise<Response>) => `${(await r).status} ${strip(await (await r).text())}`;
    const mismatch = await page(s.verify(ip(1), a.challenge, wrong(a.short!)));
    expect(mismatch).not.toContain('<html><head></head>');
    const answers = [
      await page(s.verify(ip(2), 'f'.repeat(64), '123456')), // no such request
      await page(s.verify(ip(2), 'f'.repeat(64), '123456', 'stranger@example.com')), // unknown address
      await page(s.verify(ip(2), a.challenge, 'hello')), // not a code at all
      await page(s.verify(ip(2), a.challenge, 'ABCD-EFGH-JKLM-NPQR')), // long, wrong
    ];
    for (let i = 2; i <= 5; i++) await s.verify(ip(3), a.challenge, wrong(a.short!, i));
    answers.push(await page(s.verify(ip(3), a.challenge, a.short!))); // attempts spent
    vi.setSystemTime(new Date('2027-01-01T13:00:00Z'));
    answers.push(await page(s.verify(ip(4), a.challenge, a.short!))); // expired
    for (let i = 0; i < 11; i++) await s.verify(ip(5), 'f'.repeat(64), '000000');
    answers.push(await page(s.verify(ip(5), 'f'.repeat(64), '000000'))); // source limited
    for (const answer of answers) expect(answer).toBe(mismatch);
  });
});

describe('break-glass token', () => {
  const token = (s: ReturnType<typeof setup>, value: string, from: string) =>
    s.post('/login/token', { token: value }, from);

  it('limits guesses per source, including simultaneous ones', async () => {
    const s = setup();
    await Promise.all(Array.from({ length: 10 }, (_, i) => token(s, `guess-${i}`, ip(9))));
    expect(signedIn(await token(s, 'test-access-token', ip(9)))).toBe(false);
    expect(signedIn(await token(s, 'test-access-token', ip(1)))).toBe(true);
  });

  it('keeps its budget apart from the code form', async () => {
    const s = setup();
    for (let i = 0; i < 12; i++) await s.verify(ip(5), 'f'.repeat(64), '000000');
    expect(signedIn(await token(s, 'test-access-token', ip(5)))).toBe(true);
  });

  it('is not accepted as a cookie, where nothing would count the guesses', async () => {
    const s = setup();
    const res = await app.request('/', { headers: { cookie: 'hourchit_session=test-access-token' } },
      s.env);
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe('/login');
  });

  it('starts a session that sign-out and token rotation both end', async () => {
    const s = setup();
    const res = await token(s, 'test-access-token', ip(1));
    const cookie = /hourchit_session=([^;]+)/.exec(res.headers.get('set-cookie')!)![1];
    expect(cookie).toMatch(/^[0-9a-f]{64}$/);
    expect(s.sql.prepare('SELECT email FROM sessions ORDER BY id DESC').get()).toEqual({
      email: '__break_glass__',
    });
    const open = (env = s.env) =>
      app.request('/settings', { headers: { cookie: `hourchit_session=${cookie}` } }, env);
    expect((await open()).status).toBe(200);
    expect((await open({ ...s.env, ACCESS_TOKEN: 'rotated' } as any)).status).toBe(302);
    await app.request(
      '/logout',
      { method: 'POST', headers: { cookie: `hourchit_session=${cookie}` } },
      s.env,
    );
    expect((await open()).status).toBe(302);
  });
});
