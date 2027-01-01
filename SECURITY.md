# Security policy

## Reporting a vulnerability

Report privately through [GitHub Security
Advisories](https://github.com/1507-systems/hourchit/security/advisories/new).
Please don't open a public issue for anything exploitable.

Expect an acknowledgement within a few days. This is a small project maintained
part-time; there is no bounty program.

## What this software is, security-wise

Be realistic about the threat model before deploying it.

**Authentication is an emailed one-time code.** Only addresses in the tenant's
profile can be sent one. There are no roles and no audit trail of who did what;
it is designed for a business of one. A static `ACCESS_TOKEN` remains as the
break-glass way in for when mail is down, entered at `/login/token`.

**Guessing is limited** per code, per address and per source, in ways that hold
against simultaneous requests and are not reset by asking for another code. The
limits, and how they avoid letting a stranger lock the operator out, are in
[`SPEC.md`](SPEC.md#sign-in-limits) and covered by `test/login-limits.test.ts`.
`ACCESS_TOKEN` guesses are limited per source only, so its strength still has to
come from being long and random.

**The gate fails closed.** If `ACCESS_TOKEN` is unset, every gated route returns
503 rather than serving data. There is no "open" mode, in production or locally;
local development supplies the token through `.dev.vars`. An earlier revision
did fail open, which meant a deploy that skipped `wrangler secret put` would
serve billing data to anyone with the URL. That is fixed and covered by tests in
`test/auth.test.ts`.

**The session cookie holds a random token**, and only its hash is stored:
`HttpOnly`, `Secure`, `SameSite=Lax`, 30-day expiry. Signing out revokes it on
the server. Rotating `ACCESS_TOKEN` ends every break-glass session, but not
sessions started with an emailed code; to end those, set `revoked_at` on their
rows in the `sessions` table.

**Sign-out is a POST and every response carries anti-framing headers**
(`X-Frame-Options: DENY`, `frame-ancestors 'none'`, `nosniff`, a same-origin
referrer policy). There is no script policy yet because the pages use inline
scripts; `test/security-headers.test.ts` covers what is set.

**Tenant profiles are configuration, not secrets, but they are personal data.**
A profile carries a business address, a billing email, and the home address used
to compute the mileage route. Keep real profiles out of public repositories;
this repo's `.gitignore` enforces that, and `docs/TENANTS.md` explains the split.

## Deployment checklist

- [ ] `ACCESS_TOKEN` set as a Worker secret, long and random (not a password you use elsewhere).
- [ ] The worker is on HTTPS (any `workers.dev` or Cloudflare-fronted custom domain is).
- [ ] `npm test` passes, including the `requireAuth` fail-closed cases.
- [ ] No real tenant profile is committed: `git ls-files profiles/` should show only `core.json` and `example.json`.

## Supported versions

The `main` branch is the only supported version. There are no backports.
