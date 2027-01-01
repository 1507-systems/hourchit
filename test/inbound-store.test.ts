import { describe, expect, it } from 'vitest';
import type { Email } from 'postal-mime';
import { handleEmail, MAX_INBOUND_BYTES } from '../src/email';
import { storeInbound } from '../src/inbox';
import { sqliteEnv } from './helpers/sqlite-env';

function bucket() {
  const objects = new Map<string, ArrayBuffer>();
  return { objects, put: async (k: string, v: ArrayBuffer) => void objects.set(k, v) };
}

const bytes = (s: string) => new TextEncoder().encode(s).buffer as ArrayBuffer;

const email = (over: Partial<Email> = {}) =>
  ({
    messageId: '<a@x.test>',
    from: { name: '', address: 'someone@client.test' },
    to: [{ name: '', address: 'hello@tenant.test' }],
    subject: 'Hello',
    text: 'hi',
    attachments: [],
    ...over,
  }) as unknown as Email;

describe('inbound attachments', () => {
  it('keeps two same-named attachments apart and never uses the sender filename as a key', async () => {
    const d = sqliteEnv();
    const b = bucket();
    (d.env as any).MAIL_RAW = b;
    await storeInbound(
      d.env,
      email({
        attachments: [
          { filename: '../x.pdf', mimeType: 'application/pdf', content: bytes('one') },
          { filename: '../x.pdf', mimeType: 'application/pdf', content: bytes('two') },
        ],
      } as any),
    );
    expect(b.objects.size).toBe(2);
    for (const key of b.objects.keys()) expect(key).toMatch(/^att\/\d+\/[0-9a-f-]{36}$/);
    const rows = d.sql.prepare('SELECT filename, r2_key FROM attachments').all() as any[];
    expect(rows.map((r) => r.filename)).toEqual(['../x.pdf', '../x.pdf']);
    expect(new Set(rows.map((r) => r.r2_key)).size).toBe(2);
  });
});

describe('inbound size cap', () => {
  const msg = (rawSize: number) => {
    const out = { rejected: '' as string };
    return {
      out,
      message: {
        to: 'hello@tenant.test',
        rawSize,
        raw: new Response('x').body,
        setReject: (r: string) => void (out.rejected = r),
      } as unknown as ForwardableEmailMessage,
    };
  };

  it('rejects a message over the cap and stores nothing', async () => {
    const d = sqliteEnv();
    (d.env as any).TENANT_MAIL_DOMAIN = 'tenant.test';
    const m = msg(MAX_INBOUND_BYTES + 1);
    await handleEmail(m.message, d.env);
    expect(m.out.rejected).toBe('Message too large');
    expect(d.sql.prepare('SELECT COUNT(*) AS n FROM messages').get()).toEqual({ n: 0 });
  });

  it('accepts a message at the cap', async () => {
    const d = sqliteEnv();
    (d.env as any).TENANT_MAIL_DOMAIN = 'tenant.test';
    const m = msg(MAX_INBOUND_BYTES);
    await handleEmail(m.message, d.env);
    expect(m.out.rejected).toBe('');
    expect(d.sql.prepare('SELECT COUNT(*) AS n FROM messages').get()).toEqual({ n: 1 });
  });
});
