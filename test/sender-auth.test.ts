import { describe, expect, it, vi } from 'vitest';
import { handleEmail, REJECT_AUTH, REJECT_RECIPIENT } from '../src/email';
import {
  decide,
  parseMailboxes,
  parsePolicy,
  parseVerdict,
} from '../src/domain/sender-auth';
import { sqliteEnv } from './helpers/sqlite-env';

const CF = 'Authentication-Results: mx.cloudflare.net;';

function mail(opts: { to?: string; headers?: string[]; from?: string; id?: string } = {}) {
  const headers = (opts.headers ?? []).join('\r\n');
  const raw =
    (headers ? headers + '\r\n' : '') +
    `From: ${opts.from ?? 'client@client.test'}\r\nTo: ${opts.to ?? 'billing@tenant.test'}\r\n` +
    `Message-ID: <${opts.id ?? 'm1'}@x.test>\r\nSubject: Hi\r\n\r\nbody`;
  const out = { rejected: '' };
  const message = {
    to: opts.to ?? 'billing@tenant.test',
    rawSize: raw.length,
    raw: new Response(raw).body,
    setReject: (r: string) => void (out.rejected = r),
  } as unknown as ForwardableEmailMessage;
  return { out, message };
}

async function run(m: ReturnType<typeof mail>, vars: Record<string, string> = {}) {
  const d = sqliteEnv();
  Object.assign(d.env as any, { TENANT_MAIL_DOMAIN: 'tenant.test' }, vars);
  await handleEmail(m.message, d.env);
  const rows = d.sql.prepare('SELECT auth_status, contact_id FROM messages').all() as any[];
  return { d, rows };
}

describe('parseVerdict', () => {
  const h = (value: string, key = 'Authentication-Results') => ({ key, value });
  it('reads the Cloudflare stamp', () => {
    const v = parseVerdict([h('mx.cloudflare.net; dkim=pass header.d=a.test; spf=pass (ok) smtp.mailfrom=a; dmarc=pass header.from=a.test')]);
    expect(v).toEqual({ present: true, dmarc: 'pass', spf: 'pass', dkim: 'pass' });
  });
  it('ignores a header from another server id', () => {
    expect(parseVerdict([h('mail.evil.test; dmarc=pass')]).present).toBe(false);
  });
  it('judges only the topmost Cloudflare header; a forged pass below a real fail is ignored', () => {
    const v = parseVerdict([
      h('mx.cloudflare.net; dmarc=fail'),
      h('mx.cloudflare.net; dmarc=pass'),
    ]);
    expect(v.present).toBe(true);
    expect(v.dmarc).toBe('fail');
  });
  it('ignores a forged header placed above a non-Cloudflare top header', () => {
    expect(parseVerdict([h('other.test; none'), h('mx.cloudflare.net; dmarc=pass')]).present).toBe(false);
  });
  it('does not read a result hidden in a comment', () => {
    const v = parseVerdict([h('mx.cloudflare.net; spf=softfail (dmarc=pass spf=pass)')]);
    expect(v.spf).toBe('softfail');
    expect(v.dmarc).toBeNull();
  });
  it('treats any passing DKIM signature as a pass', () => {
    const v = parseVerdict([h('mx.cloudflare.net; dkim=fail; dkim=pass')]);
    expect(v.dkim).toBe('pass');
  });
  it('ARC-Authentication-Results is not an Authentication-Results header', () => {
    expect(parseVerdict([h('i=1; mx.cloudflare.net; dmarc=pass', 'ARC-Authentication-Results')]).present).toBe(false);
  });
});

describe('decide', () => {
  const v = (dmarc: string | null, spf: string | null, dkim: string | null) => ({ present: true, dmarc, spf, dkim });
  it('rejects DMARC fail', () => expect(decide(v('fail', 'pass', 'pass'), 'reject')).toEqual({ action: 'reject' }));
  it('rejects spf+dkim fail when there is no DMARC policy', () => {
    expect(decide(v(null, 'fail', 'fail'), 'reject').action).toBe('reject');
    expect(decide(v('none', 'fail', 'fail'), 'reject').action).toBe('reject');
  });
  it('does not reject when only one of spf/dkim fails', () => {
    expect(decide(v(null, 'fail', null), 'reject')).toEqual({ action: 'accept', status: 'unverified' });
    expect(decide(v(null, 'fail', 'pass'), 'reject')).toEqual({ action: 'accept', status: 'unverified' });
  });
  it('treats softfail and neutral as inconclusive', () => {
    expect(decide(v(null, 'softfail', 'softfail'), 'reject')).toEqual({ action: 'accept', status: 'unverified' });
    expect(decide(v('temperror', 'neutral', null), 'reject').action).toBe('accept');
  });
  it('flag policy never rejects', () => {
    expect(decide(v('fail', 'fail', 'fail'), 'flag')).toEqual({ action: 'accept', status: 'unverified' });
  });
  it('no verdict is accepted unverified', () => {
    expect(decide({ present: false, dmarc: null, spf: null, dkim: null }, 'reject')).toEqual({ action: 'accept', status: 'unverified' });
  });
});

describe('alignment', () => {
  const v = (dmarc: string | null, spf: string | null, dkim: string | null) => ({ present: true, dmarc, spf, dkim });
  it('a bare SPF or DKIM pass without a DMARC pass is unverified', () => {
    expect(decide(v(null, 'pass', 'pass'), 'flag')).toEqual({ action: 'accept', status: 'unverified' });
    expect(decide(v('none', 'pass', 'pass'), 'reject')).toEqual({ action: 'accept', status: 'unverified' });
    expect(decide(v(null, null, 'pass'), 'flag')).toEqual({ action: 'accept', status: 'unverified' });
  });
  it('a DMARC pass is pass', () => {
    expect(decide(v('pass', null, null), 'flag')).toEqual({ action: 'accept', status: 'pass' });
  });
});

describe('config parsing', () => {
  it('policy defaults to flag; only an explicit reject rejects', () => {
    expect(parsePolicy(undefined)).toBe('flag');
    expect(parsePolicy('nonsense')).toBe('flag');
    expect(parsePolicy('')).toBe('flag');
    expect(parsePolicy(' FLAG ')).toBe('flag');
    expect(parsePolicy(' Reject ')).toBe('reject');
  });
  it('mailboxes: absent means any, empty means none', () => {
    expect(parseMailboxes(undefined)).toBeNull();
    expect(parseMailboxes('Billing, hello')).toEqual(['billing', 'hello']);
    expect(parseMailboxes('')).toEqual([]);
  });
});

describe('handleEmail sender authentication', () => {
  it('rejects DMARC fail at SMTP time with a neutral reason and stores nothing', async () => {
    const m = mail({ headers: [`${CF} dmarc=fail header.from=client.test`] });
    const { rows } = await run(m, { INBOUND_AUTH_POLICY: 'reject' });
    expect(m.out.rejected).toBe(REJECT_AUTH);
    expect(rows).toEqual([]);
  });

  it('rejects spf+dkim fail with no dmarc', async () => {
    const m = mail({ headers: [`${CF} spf=fail; dkim=fail`] });
    const { rows } = await run(m, { INBOUND_AUTH_POLICY: 'reject' });
    expect(m.out.rejected).toBe(REJECT_AUTH);
    expect(rows).toEqual([]);
  });

  it('stores an authenticated message as pass', async () => {
    const m = mail({ headers: [`${CF} dmarc=pass`] });
    const { rows } = await run(m);
    expect(m.out.rejected).toBe('');
    expect(rows).toEqual([{ auth_status: 'pass', contact_id: null }]);
  });

  it('stores a message with no verdict as unverified, never rejected', async () => {
    const m = mail();
    const { rows } = await run(m);
    expect(m.out.rejected).toBe('');
    expect(rows).toEqual([{ auth_status: 'unverified', contact_id: null }]);
  });

  it('stores soft results as unverified', async () => {
    const m = mail({ headers: [`${CF} spf=softfail; dkim=none`] });
    const { rows } = await run(m);
    expect(m.out.rejected).toBe('');
    expect(rows[0].auth_status).toBe('unverified');
  });

  it('spoofed verdict: a sender-written pass placed after the real fail does not rescue the mail (still rejected)', async () => {
    const m = mail({ headers: [`${CF} dmarc=fail`, 'Received: from x', `${CF} dmarc=pass`] });
    const { rows } = await run(m, { INBOUND_AUTH_POLICY: 'reject' });
    // Only the topmost header counts, so the real fail still rejects.
    expect(m.out.rejected).toBe(REJECT_AUTH);
    expect(rows).toHaveLength(0);
  });

  it('spoofed verdict: a sender-written pass under a foreign top header is not trusted', async () => {
    const m = mail({ headers: ['Authentication-Results: evil.test; none', `${CF} dmarc=pass`] });
    const { rows } = await run(m);
    expect(rows[0].auth_status).toBe('unverified');
  });

  it('spoofed verdict: a lone forged pass cannot make a failing message pass beyond unverified when another server id is on top', async () => {
    const m = mail({ headers: ['Authentication-Results: other.test; dmarc=fail', `${CF} dmarc=pass`] });
    const { rows } = await run(m);
    expect(rows[0].auth_status).toBe('unverified');
  });

  it('default policy (unset) stores a clear failure as unverified, not rejected', async () => {
    const m = mail({ headers: [`${CF} dmarc=fail`] });
    const { rows } = await run(m);
    expect(m.out.rejected).toBe('');
    expect(rows).toEqual([{ auth_status: 'unverified', contact_id: null }]);
  });

  it('auth reject text equals the recipient reject text (no mailbox probing)', () => {
    expect(REJECT_AUTH).toBe(REJECT_RECIPIENT);
  });

  it('flag policy stores a clear failure as unverified instead of rejecting', async () => {
    const m = mail({ headers: [`${CF} dmarc=fail`] });
    const { rows } = await run(m, { INBOUND_AUTH_POLICY: 'flag' });
    expect(m.out.rejected).toBe('');
    expect(rows).toEqual([{ auth_status: 'unverified', contact_id: null }]);
  });

  it('an unverified sender is not attributed to a known contact; a verified one is', async () => {
    const seed = (d: ReturnType<typeof sqliteEnv>) => {
      d.sql.prepare("INSERT INTO customers (name) VALUES ('C')").run();
      d.sql.prepare("INSERT INTO contacts (customer_id, email, name) VALUES (1, 'client@client.test', 'x')").run();
    };
    for (const [hdr, expected] of [[`${CF} dmarc=pass`, 1], [undefined, null]] as const) {
      const d = sqliteEnv();
      seed(d);
      Object.assign(d.env as any, { TENANT_MAIL_DOMAIN: 'tenant.test' });
      await handleEmail(mail({ headers: hdr ? [hdr] : [] }).message, d.env);
      expect((d.sql.prepare('SELECT contact_id FROM messages').get() as any).contact_id).toBe(expected);
    }
  });

  it('logs the decision without addresses, subject or body', async () => {
    const spy = vi.spyOn(console, 'log').mockImplementation(() => {});
    await run(mail({ headers: [`${CF} dmarc=pass`] }));
    const logged = spy.mock.calls.map((c) => String(c[0])).join('\n');
    spy.mockRestore();
    expect(logged).toContain('"decision":"pass"');
    expect(logged).not.toMatch(/client\.test|tenant\.test|billing|body|Hi/);
  });
});

describe('handleEmail mailbox allowlist', () => {
  it('rejects an unconfigured mailbox with the same reason as a foreign domain', async () => {
    const m = mail({ to: 'other@tenant.test', headers: [`${CF} dmarc=pass`] });
    const { rows } = await run(m, { INBOUND_MAILBOXES: 'billing,hello' });
    expect(m.out.rejected).toBe(REJECT_RECIPIENT);
    expect(rows).toEqual([]);
    const f = mail({ to: 'billing@elsewhere.test' });
    await run(f, { INBOUND_MAILBOXES: 'billing' });
    expect(f.out.rejected).toBe(REJECT_RECIPIENT);
  });

  it('accepts a configured mailbox, including subaddressing', async () => {
    const m = mail({ to: 'Billing+x@tenant.test', headers: [`${CF} dmarc=pass`] });
    const { rows } = await run(m, { INBOUND_MAILBOXES: 'billing' });
    expect(m.out.rejected).toBe('');
    expect(rows.length).toBe(1);
  });

  it('with no list configured, any mailbox on the domain is accepted (current behaviour)', async () => {
    const m = mail({ to: 'anything@tenant.test' });
    const { rows } = await run(m);
    expect(m.out.rejected).toBe('');
    expect(rows.length).toBe(1);
  });

  it('an empty list accepts nothing', async () => {
    const m = mail();
    await run(m, { INBOUND_MAILBOXES: '' });
    expect(m.out.rejected).toBe(REJECT_RECIPIENT);
  });
});
