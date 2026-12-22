import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { lockCliLoginFence } from '../db/cli.js';
import type { Sql } from '../db/client.js';
import { enqueueMail } from '../db/mail.js';
import type { Tx } from '../db/tx.js';
import { AppError, forbidden, notFound } from '../errors.js';
import { stableJson } from '../stable-json.js';
import { lockWorkspaceOrganization } from '../workspaces/organizations.js';
import { enrolledPasskeys, verifyStepUp } from './cli-approvals.js';
import { proofSchema } from './passkey-changes.js';
import { type Person, workspaceAccess } from './people.js';

/**
 * Turning "Can act for me" on and off (docs/specs/agent-trust.md 5). Turning
 * it on is the one moment Retainer checks that the person is there: a passkey
 * if they have one, otherwise a sign-in in the last 12 hours. It stops an
 * agent that drives their browser from trusting itself. `sql` connects as the
 * control role.
 */
export const trustTarget = z.discriminatedUnion('kind', [
  /** The connect page: this exact authorization request. */
  z.strictObject({
    kind: z.literal('consent'),
    oauth_query: z.string().min(1).max(8192),
    workspaceId: z.uuid().optional(),
  }),
  z.strictObject({ kind: z.literal('connection'), id: z.uuid() }),
  z.strictObject({ kind: z.literal('whatsapp'), workspaceId: z.uuid() }),
]);
export type TrustTarget = z.infer<typeof trustTarget>;
export type BrowserSession = { userId: string; sessionId: string };
export type TrustProof = z.infer<typeof proofSchema>;

export const trustChange = z.strictObject({ on: z.boolean(), proof: proofSchema.optional() });

const identifier = (id: string) => `retainer-agent-trust:${id}`;
const targetHash = (target: TrustTarget) =>
  createHash('sha256').update(stableJson(target)).digest('base64url');

/** The passkey challenge for turning trust on, or null when the person has no passkey. */
export async function trustOptions(
  sql: Sql,
  session: BrowserSession,
  target: TrustTarget,
  origin: string,
) {
  const keys = await enrolledPasskeys(sql, session.userId);
  if (!keys.length) return { passkey: null };
  const id = randomUUID();
  const challenge = randomBytes(32).toString('base64url');
  const value = JSON.stringify({ session, target: targetHash(target), challenge });
  await sql`insert into auth_verifications (identifier, value, expires_at)
    values (${identifier(id)}, ${value}, clock_timestamp() + interval '3 minutes')`;
  return {
    passkey: {
      id,
      options: {
        challenge,
        rpId: new URL(origin).hostname,
        userVerification: 'required',
        allowCredentials: keys.map((key) => ({ id: key.credential_id, type: 'public-key' })),
      },
    },
  };
}

/** Refuses unless the person is there now. It runs in the transaction that turns trust on. */
export async function requirePresence(
  tx: Tx,
  session: BrowserSession,
  target: TrustTarget,
  origin: string,
  proof?: TrustProof,
) {
  // Fences a passkey enrolled or removed meanwhile, without blocking Better
  // Auth's own connection from recording the consent that references this row.
  await tx`select id from users where id=${session.userId} and disabled_at is null for no key update`;
  const keys = await enrolledPasskeys(tx, session.userId);
  if (!keys.length) {
    const [fresh] = await tx`select id from sessions where id=${session.sessionId}
      and user_id=${session.userId} and expires_at > clock_timestamp()
      and created_at > clock_timestamp() - interval '12 hours'`;
    if (!fresh)
      throw new AppError(403, 'sign_in_required', 'Sign in again to let this agent act for you.');
    return;
  }
  if (!proof)
    throw new AppError(403, 'passkey_required', 'Use your passkey to let this agent act for you.');
  const [stored] = await tx<{ value: string }[]>`delete from auth_verifications
    where identifier=${identifier(proof.id)} and expires_at > clock_timestamp() returning value`;
  if (!stored)
    throw new AppError(403, 'passkey_failed', 'This passkey request has expired. Try again.');
  const asked = JSON.parse(stored.value) as {
    session: BrowserSession;
    target: string;
    challenge: string;
  };
  if (
    asked.session.userId !== session.userId ||
    asked.session.sessionId !== session.sessionId ||
    asked.target !== targetHash(target)
  )
    throw new AppError(403, 'passkey_failed', 'The passkey proof is for a different connection.');
  await verifyStepUp(tx, session.userId, origin, asked.challenge, proof.assertion, keys);
}

/** Tells the person at once, so trust they did not give is noticed (agent-trust spec 9). */
export async function mailTrusted(
  tx: Tx,
  userId: string,
  agent: string,
  workspaceId: string | null,
  origin: string,
) {
  const [person] = await tx<{ email: string; workspace: string | null }[]>`
    select u.email, (select name from workspaces where id=${workspaceId}) as workspace
    from users u where u.id=${userId} and u.email_verified and u.disabled_at is null`;
  if (!person) return;
  const where = person.workspace ?? 'every workspace you can open';
  await enqueueMail(tx, {
    recipient: person.email,
    subject: `${agent} can now act for you in Retainer`,
    body:
      `${agent} can make decisions you ask for in ${where}, such as turning on automations and accepting changes.\n` +
      'If this was not you, turn it off or disconnect it in Your account.',
    link: `${origin}/app/account`,
  });
}

/** Records the switch for an app whose consent for this workspace was just stored. */
export async function setAppTrust(
  tx: Tx,
  grant: { workspaceId: string; userId: string; clientId: string },
  on: boolean,
  origin: string,
) {
  const { workspaceId, userId, clientId } = grant;
  if (!on) {
    await tx`delete from agent_trust where workspace_id=${workspaceId}
      and user_id=${userId} and client_id=${clientId}`;
    return;
  }
  const [consent] = await tx<{ scopes: string[]; app: string }[]>`
    select oc.scopes, coalesce(c.name, c.client_id) as app
    from oauth_consents oc join oauth_clients c on c.client_id=oc.client_id
    where oc.reference_id=${workspaceId} and oc.user_id=${userId} and oc.client_id=${clientId}`;
  if (!consent?.scopes.some((scope) => scope === 'write' || scope === 'admin'))
    throw forbidden('Only an app that can write can act for you.');
  const [added] = await tx`insert into agent_trust (workspace_id, user_id, client_id)
    values (${workspaceId}, ${userId}, ${clientId}) on conflict do nothing returning client_id`;
  if (added) await mailTrusted(tx, userId, consent.app, workspaceId, origin);
}

/**
 * Turns the switch of a connected app or a CLI login. Only its own person can
 * turn it on; an admin of the workspace can also turn an app's off, as they
 * can disconnect it.
 */
export async function setConnectionTrust(
  sql: Sql,
  person: Person,
  session: BrowserSession,
  id: string,
  change: z.infer<typeof trustChange>,
  origin: string,
) {
  const target = { kind: 'connection', id } as const;
  await sql.begin(async (tx) => {
    const [login] = await tx<{ machine_name: string }[]>`
      select machine_name from cli_logins
      where id=${id} and user_id=${person.id} and revoked_at is null`;
    if (login) {
      if (change.on) await requirePresence(tx, session, target, origin, change.proof);
      await lockCliLoginFence(tx, id, false);
      const [changed] = await tx`update cli_logins
        set trusted_at=${change.on ? tx`clock_timestamp()` : null}
        where id=${id} and user_id=${person.id} and revoked_at is null
          and (trusted_at is null)=${change.on} returning id`;
      if (changed && change.on)
        await mailTrusted(tx, person.id, `Retainer CLI on ${login.machine_name}`, null, origin);
      return;
    }
    const find = () => tx<{ user_id: string; client_id: string; workspace_id: string }[]>`
      select oc.user_id, oc.client_id, w.id as workspace_id from oauth_consents oc
      join workspaces w on w.id=oc.reference_id and w.deletion_scheduled_at is null
      where oc.id=${id}`;
    const [found] = await find();
    if (!found) throw notFound('connection');
    await lockWorkspaceOrganization(tx, found.workspace_id);
    const [consent] = await find();
    if (!consent) throw notFound('connection');
    const { role } = await workspaceAccess(tx, person, consent.workspace_id);
    const own = consent.user_id === person.id;
    if (!own && (change.on || role !== 'admin'))
      throw forbidden('Only the person who connected this app can let it act for them.');
    if (change.on) {
      if (role === 'viewer') throw forbidden('A viewer’s agent can only read.');
      await requirePresence(tx, session, target, origin, change.proof);
    }
    const { workspace_id: workspaceId, user_id: userId, client_id: clientId } = consent;
    await setAppTrust(tx, { workspaceId, userId, clientId }, change.on, origin);
  });
}

/** Turns the switch of the member's own WhatsApp link to this workspace. */
export async function setWhatsAppTrust(
  sql: Sql,
  person: Person,
  session: BrowserSession,
  workspaceId: string,
  change: z.infer<typeof trustChange>,
  origin: string,
) {
  await sql.begin(async (tx) => {
    await lockWorkspaceOrganization(tx, workspaceId);
    const { role } = await workspaceAccess(tx, person, workspaceId);
    if (change.on) {
      if (role === 'viewer') throw forbidden('A viewer’s agent can only read.');
      await requirePresence(tx, session, { kind: 'whatsapp', workspaceId }, origin, change.proof);
    }
    const [link] = await tx<{ trusted: boolean }[]>`
      select trusted_at is not null as trusted from agent_whatsapp_links
      where user_id=${person.id} and workspace_id=${workspaceId} for no key update`;
    if (!link) throw notFound('WhatsApp connection');
    if (link.trusted === change.on) return;
    await tx`update agent_whatsapp_links set trusted_at=${change.on ? tx`clock_timestamp()` : null}
      where user_id=${person.id} and workspace_id=${workspaceId}`;
    if (change.on)
      await mailTrusted(tx, person.id, 'The Retainer agent on WhatsApp', workspaceId, origin);
  });
}
