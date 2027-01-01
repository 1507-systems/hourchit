import type { Context, Next } from 'hono';
import { getCookie, setCookie, deleteCookie } from 'hono/cookie';
import type { Env } from './env';
import { esc } from './ui/html';
import {
  APP_ICON_LINKS,
  BRAND_FOOTER_STYLE,
  BRAND_TOKENS,
  WORDMARK_STYLE,
  brandFooter,
  wordmark,
} from './ui/theme';
import { loadProfile } from './config/profiles';
import {
  CODE_TTL_MINUTES,
  LONG_CODE_TTL_MINUTES,
  RATE_WINDOW_MINUTES,
  generateSessionToken,
  isAllowedLogin,
  normalizeEmail,
  sourceBucket,
} from './domain/otp';
import {
  claimSourceGuess,
  createBreakGlassSession,
  issueCode,
  redeemCode,
  revokeSession,
  sessionEmail,
} from './sessions';
import { loginCodeMessage, sendMail } from './mail/send';

const COOKIE = 'hourchit_session';

export interface AuthVariables {
  userKey: string;
}

type Ctx = Context<{ Bindings: Env; Variables: AuthVariables }>;

/**
 * Compare two strings in time independent of how many leading characters
 * match, so an attacker can't recover the token one character at a time by
 * timing responses. The loop always walks the longer of the two inputs; the
 * length mismatch itself is folded into the result rather than short-circuiting.
 */
export function timingSafeEqual(a: string, b: string): boolean {
  const enc = new TextEncoder();
  const ea = enc.encode(a);
  const eb = enc.encode(b);
  let diff = ea.length ^ eb.length;
  const len = Math.max(ea.length, eb.length);
  for (let i = 0; i < len; i++) {
    // Out-of-range indices read as undefined; `?? 0` keeps the XOR well-defined
    // without breaking out of the loop early.
    diff |= (ea[i] ?? 0) ^ (eb[i] ?? 0);
  }
  return diff === 0;
}

/**
 * The addresses allowed to receive a login code.
 *
 * Derived from the tenant profile rather than from a table, because the set of
 * people who may sign in is a deployment decision, not something the app should
 * be able to grow on its own. `business.email` is always included: the operator
 * is whoever reads the business mailbox.
 */
export function allowedLoginEmails(env: Env): string[] {
  const profile = loadProfile(env.TENANT_PROFILE);
  const extra = profile.settings.loginEmails ?? [];
  return [profile.business.email, ...extra].map(normalizeEmail);
}

/**
 * Gate every real route.
 *
 * ONE way in: a session cookie. A session is minted by redeeming an emailed
 * code, which is the normal path, or by presenting the static ACCESS_TOKEN at
 * /login/token. That second path is BREAK-GLASS. It stays because an auth system
 * whose only path runs through a third party's mail is one that locks you out of
 * your own invoices the morning that mail breaks -- which is also the morning
 * you need to send one.
 *
 * The token itself is NOT accepted as a cookie. It used to be, which made every
 * route in the app a place to guess it with nothing counting the guesses.
 *
 * FAILS CLOSED. With no ACCESS_TOKEN configured the app 503s rather than
 * opening: an earlier revision called next() in that case, which meant a deploy
 * that forgot `wrangler secret put` served a client's billing data to anyone who
 * found the workers.dev URL.
 */
export async function requireAuth(c: Ctx, next: Next): Promise<Response | void> {
  if (!c.env.ACCESS_TOKEN) {
    return c.text(
      'HourChit is not configured: ACCESS_TOKEN is unset. Set it as a Worker ' +
        'secret (production) or in .dev.vars (local) before using this app.',
      503,
    );
  }
  const cookie = getCookie(c, COOKIE);
  if (!cookie) return c.redirect('/login');

  // A session lookup that throws (no DB binding, D1 unavailable) must deny
  // rather than 500. An auth check is the one place where an unexpected error
  // has to resolve to "not signed in", never to "assume the best".
  try {
    const email = await sessionEmail(c.env, cookie, new Date());
    if (email) {
      c.set('userKey', normalizeEmail(email));
      return next();
    }
  } catch (e) {
    console.error('session lookup failed, denying:', (e as Error).message);
  }

  return c.redirect('/login');
}

// ---- Pages -----------------------------------------------------------------

function page(title: string, body: string): string {
  return `<!doctype html>
<html><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
${APP_ICON_LINKS}
<title>${esc(title)} · HourChit</title>
<style>
${BRAND_TOKENS}
${WORDMARK_STYLE}
${BRAND_FOOTER_STYLE}
body{font-family:var(--sans);background:var(--paper);color:var(--text);
  max-width:22rem;margin:4rem auto;padding:0 1rem}
h1{margin:0 0 1.6rem}
.wordmark{font-size:1.5rem}
label{display:block;font-family:var(--mono);font-size:.72rem;text-transform:uppercase;letter-spacing:.08em;
  color:var(--text-dim);margin:.6rem 0 .2rem}
input,button{font-size:1rem;padding:.6rem;width:100%;box-sizing:border-box;margin:.3rem 0;
  border-radius:.4rem;border:1px solid var(--rule);background:var(--paper);color:var(--text);font-family:var(--sans)}
/* The login form's only button is a neutral ink chip, same as everywhere
   else in the app -- signing in is not an "on the clock" action, so amber
   stays out of it entirely. */
button{background:var(--ink-2);color:var(--btn-ink-fg);border:0;cursor:pointer;font-weight:600}
input:focus-visible,button:focus-visible{outline:2px solid var(--ink-2);outline-offset:1px}
.err{color:var(--text);font-weight:600}
.err::before{content:"\\26A0  "}
.note{color:var(--text-dim);font-size:.9rem}
input[autocomplete=one-time-code]{font-size:1.6rem;letter-spacing:.4em;text-align:center;font-family:var(--mono)}
</style>
</head><body><h1>${wordmark()}</h1>
${body}
${brandFooter()}
</body></html>`;
}

/** Step one: ask which mailbox to send a code to. */
export function loginPage(c: Ctx, error = '', prefill = ''): Response {
  return c.html(
    page(
      'Sign in',
      `${error ? `<p class="err">${esc(error)}</p>` : ''}
<form method="post" action="/login">
<label>Email address<input type="email" name="email" autofocus required value="${esc(prefill)}"></label>
<button type="submit">Email me a code</button>
</form>`,
    ),
  );
}

/**
 * Step two: enter the code.
 *
 * `challenge` ties a six digit code to this page: only the page that asked can
 * guess at it. It rides in the form rather than a cookie because the privacy
 * policy promises one cookie, and because two open tabs then just work.
 *
 * The longer-code form is ALWAYS there. Showing it only when a long code was
 * sent would tell a stranger that the address is real and under pressure. The
 * six digit input stays exactly as it is: iOS offers the code from the email
 * above the keyboard only for that combination of attributes.
 */
export function codePage(c: Ctx, email: string, challenge: string, error = ''): Response {
  const hidden = `<input type="hidden" name="email" value="${esc(email)}">
<input type="hidden" name="challenge" value="${esc(challenge)}">`;
  return c.html(
    page(
      'Enter your code',
      `${error ? `<p class="err">${esc(error)}</p>` : ''}
<p class="note">If <strong>${esc(email)}</strong> can sign in, a code is on its way.
Enter it on this page within ${CODE_TTL_MINUTES} minutes.</p>
<form method="post" action="/login/verify">
${hidden}
<label>Code<input name="code" inputmode="numeric" autocomplete="one-time-code"
 pattern="[0-9]{6}" maxlength="6" autofocus required></label>
<button type="submit">Sign in</button>
</form>
<details class="note"><summary>Have a longer code?</summary>
<p>We sometimes email a longer code made of letters and numbers. The newest one
from the last ${LONG_CODE_TTL_MINUTES} minutes works here, even if you did not ask for it.</p>
<form method="post" action="/login/verify">
${hidden}
<label>Longer code<input type="text" name="code" autocomplete="off" autocapitalize="characters"
 spellcheck="false" maxlength="40" required></label>
<button type="submit">Sign in with longer code</button>
</form>
</details>
<p class="note">No new email after a few minutes? Look for a longer code sent in the last
${LONG_CODE_TTL_MINUTES} minutes and use it above. If there is none, wait ${RATE_WINDOW_MINUTES} minutes, then
<a href="/login">ask again or use a different address</a>.</p>`,
    ),
  );
}

// ---- Handlers --------------------------------------------------------------

/**
 * Request a code.
 *
 * ALWAYS renders the same next screen, whether or not the address is allowed
 * and whether or not it was rate limited. Telling an anonymous visitor "that
 * address cannot sign in" hands them a way to test addresses one at a time, and
 * telling them "slow down" confirms the address is real.
 */
export async function handleLoginRequest(c: Ctx): Promise<Response> {
  const body = await c.req.parseBody();
  const raw = String(body.email ?? '');
  const email = normalizeEmail(raw);
  if (!email.includes('@')) return loginPage(c, 'Enter an email address.', raw);

  const challenge = generateSessionToken();
  if (isAllowedLogin(email, allowedLoginEmails(c.env))) {
    const bucket = await requestBucket(c);
    await finishAfterResponse(
      c,
      sendCode(c.env, { email, challenge, bucket }).catch((e) =>
        // Failing loudly would tell an anonymous visitor that this address is
        // real. Log it and show the same screen. The operator sees no code
        // arrive and can fall back to the break-glass token.
        console.error('login code not sent:', (e as Error).message),
      ),
    );
  }

  return codePage(c, email, challenge);
}

async function sendCode(
  env: Env,
  request: { email: string; challenge: string; bucket: number },
): Promise<void> {
  const issued = await issueCode(env, request, new Date());
  if (!issued) return;
  const business = loadProfile(env.TENANT_PROFILE).business.name;
  await sendMail(env.EMAIL, env.LOGIN_MAIL_FROM, loginCodeMessage(request.email, issued, business));
}

/**
 * Let work finish after the page has been sent.
 *
 * Storing and mailing a code takes long enough to measure, so waiting for it
 * would answer the question the page is careful not to: whether this address
 * can sign in.
 */
async function finishAfterResponse(c: Ctx, work: Promise<void>): Promise<void> {
  let ctx: Ctx['executionCtx'];
  try {
    ctx = c.executionCtx;
  } catch {
    // Hono throws when there is no execution context, which is only in tests.
    return work;
  }
  ctx.waitUntil(work);
}

/** The shared group this request's source is counted in. Never an address. */
function requestBucket(c: Ctx): Promise<number> {
  // Set by Cloudflare itself, which overwrites anything the client sent.
  const ip = c.req.header('cf-connecting-ip') ?? 'unknown';
  return sourceBucket(ip, c.env.ACCESS_TOKEN ?? '');
}

/**
 * Redeem a code and start a session.
 *
 * ONE message for every failure. Separate ones ("expired", "too many attempts",
 * "already used") told a stranger whether the address was real and how their
 * guessing was going.
 */
export async function handleLoginVerify(c: Ctx): Promise<Response> {
  const body = await c.req.parseBody();
  const email = normalizeEmail(String(body.email ?? ''));
  const challenge = String(body.challenge ?? '');
  const sessionToken = await redeemCode(
    c.env,
    { email, challenge, submitted: String(body.code ?? ''), bucket: await requestBucket(c) },
    new Date(),
  );
  if (!sessionToken) {
    return codePage(
      c,
      email,
      challenge,
      'That code did not work. Check it, or ask for a new one.',
    );
  }

  setSessionCookie(c, sessionToken);
  return c.redirect('/');
}

/**
 * The shared-token form, kept working for break-glass.
 *
 * Reachable at /login/token rather than /login, so the emailed-code flow is the
 * one anybody lands on.
 */
export function tokenLoginPage(c: Ctx, error = ''): Response {
  return c.html(
    page(
      'Break-glass sign in',
      `${error ? `<p class="err">${esc(error)}</p>` : ''}
<p class="note">For use when email is unavailable. The ordinary way in is
<a href="/login">a code sent to your email</a>.</p>
<form method="post" action="/login/token">
<label>Access token<input type="password" name="token" autofocus></label>
<button type="submit">Sign in</button>
</form>`,
    ),
  );
}

export async function handleTokenLogin(c: Ctx): Promise<Response> {
  const body = await c.req.parseBody();
  const token = String(body.token ?? '');
  const now = new Date();
  // Counted before comparing, and answered the same either way, so a source
  // that has run out cannot tell that its guesses stopped being looked at.
  // Limited per source ONLY: a limit shared by everyone would let a stranger
  // switch off the way in that exists for when everything else is broken.
  const mayGuess = await claimSourceGuess(c.env, 'token', await requestBucket(c), now);
  if (mayGuess && c.env.ACCESS_TOKEN && timingSafeEqual(token, c.env.ACCESS_TOKEN)) {
    setSessionCookie(c, await createBreakGlassSession(c.env, now));
    return c.redirect('/');
  }
  return tokenLoginPage(c, 'That token did not work.');
}

export async function handleLogout(c: Ctx): Promise<Response> {
  const cookie = getCookie(c, COOKIE);
  // Revoke the row too, so the cookie is dead even if it was copied elsewhere.
  if (cookie) await revokeSession(c.env, cookie, new Date());
  deleteCookie(c, COOKIE, { path: '/' });
  return c.redirect('/login');
}

function setSessionCookie(c: Ctx, value: string): void {
  setCookie(c, COOKIE, value, {
    httpOnly: true,
    secure: true,
    sameSite: 'Lax',
    path: '/',
    maxAge: 60 * 60 * 24 * 30,
  });
}
