/**
 * Cloudflare Email Routing entry point.
 *
 * Addresses are <mailbox>@<tenant>.hourchit.app -- one Worker per tenant, one
 * DOMAIN per tenant -- so this handler's job is to confirm the mail is for this
 * tenant's domain, store it, and stop.
 * It deliberately does not classify, parse bookings, or send anything: inbound
 * mail is unauthenticated input and may only ever create a record.
 */
import type { Env } from './env';
import { mailboxFor } from './domain/inbound';
import { parseRaw, storeInbound } from './inbox';
import { decide, parseMailboxes, parsePolicy, parseVerdict, singleFromDomain } from './domain/sender-auth';

/**
 * One neutral reason for every "not accepted" outcome about the recipient, so
 * the bounce does not reveal which mailboxes exist or which domain this is.
 */
export const REJECT_RECIPIENT = 'Message not accepted';
// Deliberately identical to REJECT_RECIPIENT: a different text would let a prober
// tell an existing mailbox from a missing one.
export const REJECT_AUTH = REJECT_RECIPIENT;

/**
 * Largest message stored. Anyone on the internet can send to this address, so
 * without a cap one sender could fill the database and the bucket. Rejected
 * mail bounces to the sender with the reason below.
 */
export const MAX_INBOUND_BYTES = 20 * 1024 * 1024;

export async function handleEmail(
  message: ForwardableEmailMessage,
  env: Env,
): Promise<void> {
  // No default. A guessed mail domain would either reject this tenant's real
  // mail or, worse, accept another tenant's.
  const domain = env.TENANT_MAIL_DOMAIN;
  const mailbox = domain ? mailboxFor(message.to, domain) : null;

  // Not this tenant's domain. Reject rather than silently accept: a message we
  // do not store must not look delivered to the sender.
  if (mailbox === null) {
    message.setReject(REJECT_RECIPIENT);
    return;
  }

  // Mailbox allowlist from tenant config; absent means any mailbox.
  const allowed = parseMailboxes(env.INBOUND_MAILBOXES);
  if (allowed !== null && !allowed.includes(mailbox)) {
    console.log(JSON.stringify({ evt: 'inbound', decision: 'reject', reason: 'mailbox' }));
    message.setReject(REJECT_RECIPIENT);
    return;
  }

  if (message.rawSize > MAX_INBOUND_BYTES) {
    message.setReject('Message too large');
    return;
  }

  const raw = await new Response(message.raw).arrayBuffer();
  const email = await parseRaw(raw);

  // Sender authentication. The reject happens here, during the SMTP
  // transaction, so the bounce goes to the sending server and never to a
  // forged return address (no backscatter, and we never send mail ourselves).
  const verdict = parseVerdict(email.headers ?? []);
  const decision = decide(
    verdict,
    parsePolicy(env.INBOUND_AUTH_POLICY),
    singleFromDomain(email.headers ?? [], email.from?.address),
  );
  // No addresses, subjects or bodies in logs: verdict results only.
  console.log(
    JSON.stringify({
      evt: 'inbound',
      decision: decision.action === 'reject' ? 'reject' : decision.status,
      reason: decision.action === 'reject' ? 'auth' : undefined,
      verdict: verdict.present
        ? { dmarc: verdict.dmarc, spf: verdict.spf, dkim: verdict.dkim }
        : 'none',
    }),
  );
  if (decision.action === 'reject') {
    message.setReject(REJECT_AUTH);
    return;
  }

  // Stored BEFORE returning. Cloudflare treats a clean return as accepted, so
  // acknowledging first and writing later would lose mail the sender believes
  // was delivered.
  await storeInbound(env, email, { transport: 'cf-email-routing', rawBytes: raw, authStatus: decision.status });
}
