/**
 * Response headers on every route, and sign-out as a POST. Driven through the
 * real app with the real SQL, like the other sign-in tests.
 */
import { describe, expect, it } from 'vitest';
import { app } from '../src/index';
import { sqliteEnv } from './helpers/sqlite-env';

const TOKEN = 'test-access-token';

async function signIn(d: ReturnType<typeof sqliteEnv>) {
  const res = await app.request(
    '/login/token',
    {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', 'cf-connecting-ip': '198.51.100.9' },
      body: new URLSearchParams({ token: TOKEN }).toString(),
    },
    d.env,
  );
  return /hourchit_session=([^;]+)/.exec(res.headers.get('set-cookie')!)![1];
}

const open = (d: ReturnType<typeof sqliteEnv>, cookie: string, path = '/settings') =>
  app.request(path, { headers: { cookie: `hourchit_session=${cookie}` } }, d.env);

describe('response headers', () => {
  it('forbid framing and content sniffing on an unauthenticated page', async () => {
    const res = await app.request('/login', {}, sqliteEnv().env);
    expect(res.headers.get('x-frame-options')).toBe('DENY');
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    expect(res.headers.get('content-security-policy')).toContain("frame-ancestors 'none'");
    expect(res.headers.get('referrer-policy')).toBe('same-origin');
  });

  it('are also set on an authenticated page and on a redirect', async () => {
    const d = sqliteEnv();
    const cookie = await signIn(d);
    for (const res of [await open(d, cookie), await app.request('/', {}, d.env)]) {
      expect(res.headers.get('x-frame-options')).toBe('DENY');
      expect(res.headers.get('content-security-policy')).toContain("frame-ancestors 'none'");
    }
  });
});

describe('sign-out', () => {
  it('is a form that posts, not a link', async () => {
    const d = sqliteEnv();
    const cookie = await signIn(d);
    const html = await (await open(d, cookie)).text();
    expect(html).toContain('<form method="post" action="/logout"');
    expect(html).not.toContain('href="/logout"');
  });

  it('is not triggered by a GET: the session stays valid', async () => {
    const d = sqliteEnv();
    const cookie = await signIn(d);
    const res = await open(d, cookie, '/logout');
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe('/');
    expect((await open(d, cookie)).status).toBe(200);
  });

  it('ends the session when posted', async () => {
    const d = sqliteEnv();
    const cookie = await signIn(d);
    const res = await app.request(
      '/logout',
      { method: 'POST', headers: { cookie: `hourchit_session=${cookie}` } },
      d.env,
    );
    expect(res.headers.get('location')).toBe('/login');
    expect((await open(d, cookie)).status).toBe(302);
  });
});
