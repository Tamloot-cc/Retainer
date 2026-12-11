import { randomUUID } from 'node:crypto';
import { RECORDER_CLIENT_ID } from '@retainer/shared';
import { beforeAll, describe, expect, it } from 'vitest';
import { requestHash } from '../../src/idempotency.js';
import { rebuildLinkedInIdentifiers } from '../../src/records/rebuild-linkedin.js';
import { setOrganizationMember, setWorkspaceMember } from '../../src/workspaces/organizations.js';
import { type AccountsTestApp, ORIGIN, startAccountsApp } from '../helpers/accounts.js';
import { useTestDatabase } from '../helpers/db.js';
import { connect, token } from '../helpers/oauth.js';

const db = useTestDatabase();
let app: AccountsTestApp;
beforeAll(() => {
  app = startAccountsApp(db);
});

type Workspace = { owner: { cookie: string; userId: string }; id: string };

async function workspace(name: string, template = 'sales'): Promise<Workspace> {
  const owner = await app.signIn({ name: `Owner of ${name}` });
  const response = await app.account('/account/workspaces', {
    cookie: owner.cookie,
    method: 'POST',
    body: { name, template },
  });
  expect(response.status).toBe(201);
  return { owner, id: ((await response.json()) as { id: string }).id };
}

const recorderResource = `${ORIGIN}/recorder`;

function credentials(cookie: string, workspaceId: string, allowLinkedIn = true) {
  return connect(app.accounts, {
    clientId: RECORDER_CLIENT_ID,
    cookie,
    workspaceId,
    redirectUri: 'http://127.0.0.1:42451/callback',
    resource: recorderResource,
    scope: 'recorder offline_access',
    ...(allowLinkedIn && { recorderLinkedIn: true }),
  });
}

async function login(cookie: string, workspaceId: string) {
  return (await credentials(cookie, workspaceId)).access_token;
}

function post(accessToken: string, path: string, body: object) {
  return app.api.request(path, {
    method: 'POST',
    headers: { authorization: `Bearer ${accessToken}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

const profileUrl = 'https://www.linkedin.com/in/dana-cohen/';
const lookup = (accessToken: string, threadId: string, profile = profileUrl) =>
  post(accessToken, '/v1/recorder/linkedin/contact', { threadId, profileUrl: profile });

type Row = { text: string; sender?: string; displayedAt?: string; occurredAt?: string };
const rows = (...texts: string[]): Row[] =>
  texts.map((text) => ({ text, sender: 'Dana Cohen', displayedAt: 'Today' }));

function snapshot(
  accessToken: string,
  input: {
    threadId: string;
    expectedRevisionId: string | null;
    messages: Row[];
    captureId?: string;
    truncated?: boolean;
    profileUrl?: string;
  },
) {
  return post(accessToken, '/v1/recorder/linkedin/snapshots', {
    profileUrl,
    captureId: randomUUID(),
    ...input,
  });
}

async function addContact(target: Workspace, values: Record<string, unknown>) {
  const response = await app.v1('/v1/objects/person/records', {
    cookie: target.owner.cookie,
    workspace: target.id,
    method: 'POST',
    body: { values: { name: { first: 'Dana', last: 'Cohen' }, ...values } },
  });
  expect(response.status, await response.clone().text()).toBe(201);
  return ((await response.json()) as { id: string }).id;
}

const linkedin = (url: string) => ({ linkedinUrl: { primary: { url }, additional: [] } });

async function content(target: Workspace, eventId: string) {
  const texts: string[] = [];
  const ids: string[] = [];
  let after: string | null = null;
  do {
    const response = await app.v1(
      `/v1/events/${eventId}/content${after ? `?after=${after}` : ''}`,
      { cookie: target.owner.cookie, workspace: target.id },
    );
    expect(response.status).toBe(200);
    const page = (await response.json()) as {
      parts: { id: string; text: string }[];
      nextAfter: string | null;
    };
    texts.push(...page.parts.map((p) => p.text));
    ids.push(...page.parts.map((p) => p.id));
    after = page.nextAfter;
  } while (after);
  return { texts, ids };
}

async function activity(target: Workspace) {
  const response = await app.v1('/v1/events/query', {
    cookie: target.owner.cookie,
    workspace: target.id,
    method: 'POST',
    body: {},
  });
  expect(response.status).toBe(200);
  return (
    (await response.json()) as { records: { id: string; event: { channel: string } }[] }
  ).records.filter((r) => r.event.channel === 'linkedin');
}

type Imported = { matched: true; revisionId: string; eventId: string; created: boolean };

/** Synthetic opaque member IDs; never a real profile. The first two differ only by case. */
const OPAQUE = 'ACoAASynthTestIdQwErTy01_-';
const OPAQUE_OTHER_CASE = 'ACoAASynthTestIdqWeRtY01_-';
const opaque = (id: string) => `https://www.linkedin.com/in/${id}`;

async function linkedInIdentifiers(target: Workspace) {
  return db.owner<{ record_id: string; field_id: string; value: string }[]>`
    select record_id, field_id, value from record_identifiers
    where workspace_id=${target.id} and kind='linkedin' order by record_id, field_id, value`;
}

async function eventContacts(target: Workspace, eventId: string) {
  return (
    await db.owner<{ record_id: string }[]>`
      select record_id from event_links where workspace_id=${target.id} and event_id=${eventId}`
  ).map((r) => r.record_id);
}

describe('LinkedIn thread snapshots', () => {
  it('advertises the capability and keeps consent through refresh', async () => {
    const target = await workspace('Consent');
    for (const allowed of [false, true]) {
      const granted = await credentials(target.owner.cookie, target.id, allowed);
      const refreshed = await token(app.accounts, {
        grant_type: 'refresh_token',
        client_id: RECORDER_CLIENT_ID,
        resource: recorderResource,
        refresh_token: granted.refresh_token ?? '',
      });
      expect(refreshed.status).toBe(200);
      const { access_token: rotated } = (await refreshed.json()) as { access_token: string };
      for (const access of [granted.access_token, rotated]) {
        const me = await app.api.request('/v1/recorder/me', {
          headers: { authorization: `Bearer ${access}` },
        });
        expect(await me.json()).toMatchObject({
          canRecord: true,
          linkedinSyncMode: 'thread-snapshot',
          canSyncLinkedIn: allowed,
        });
        expect((await lookup(access, 'consent-thread')).status).toBe(allowed ? 200 : 403);
      }
    }
  });

  it('refuses viewers, general event writes and missing bindings', async () => {
    const target = await workspace('Access');
    const [row] = await db.owner<{ organization_id: string }[]>`
      select organization_id from workspaces where id=${target.id}`;
    const email = 'linkedin-viewer@example.test';
    const viewer = await app.signIn({ email });
    await setOrganizationMember(db.owner, {
      organization: row?.organization_id ?? '',
      email,
      role: 'member',
    });
    await setWorkspaceMember(db.owner, { workspace: target.id, email, role: 'viewer' });
    await expect(credentials(viewer.cookie, target.id)).rejects.toThrow(/consent answered 403/);
    const plain = await credentials(viewer.cookie, target.id, false);
    expect((await lookup(plain.access_token, 'viewer-thread')).status).toBe(403);
    const owner = await login(target.owner.cookie, target.id);
    expect((await post(owner, '/v1/events', { type: 'conversation' })).status).toBe(403);

    const starter = await workspace('No LinkedIn field', 'starter');
    const response = await lookup(await login(starter.owner.cookie, starter.id), 'starter-thread');
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: { code: 'workspace_binding_missing' } });
  });

  it('matches one contact by canonical profile, including Unicode slugs on local hosts', async () => {
    const target = await workspace('Matching');
    const other = await workspace('Other workspace');
    await addContact(other, linkedin('https://linkedin.com/in/dana-cohen'));
    const access = await login(target.owner.cookie, target.id);
    expect(await (await lookup(access, 'match-thread')).json()).toEqual({ matched: false });

    await addContact(target, linkedin('il.linkedin.com/in/Dana-Cohen?trk=x'));
    expect(await (await lookup(access, 'match-thread')).json()).toEqual({
      matched: true,
      revisionId: null,
    });
    const hebrew = `https://www.linkedin.com/in/${encodeURIComponent('שני-כהן')}/`;
    await addContact(target, linkedin('https://il.linkedin.com/in/שני-כהן'));
    expect(await (await lookup(access, 'hebrew-thread', hebrew)).json()).toEqual({
      matched: true,
      revisionId: null,
    });

    await addContact(target, linkedin('https://www.linkedin.com/in/dana-cohen'));
    expect(await (await lookup(access, 'match-thread')).json()).toEqual({ matched: false });
    const ambiguous = await snapshot(access, {
      threadId: 'match-thread',
      expectedRevisionId: null,
      messages: rows('Hello'),
    });
    expect(await ambiguous.json()).toEqual({ matched: false });
  });

  it('keeps opaque IDs that differ only by case apart, each matching its own contact', async () => {
    const target = await workspace('Opaque IDs');
    const first = await addContact(target, linkedin(opaque(OPAQUE)));
    const second = await addContact(target, {
      name: { first: 'Lee', last: 'Other' },
      ...linkedin(`il.linkedin.com/in/${OPAQUE_OTHER_CASE}/?trk=x`),
    });
    expect((await linkedInIdentifiers(target)).map((r) => r.value).sort()).toEqual(
      [OPAQUE, OPAQUE_OTHER_CASE].sort(),
    );
    const access = await login(target.owner.cookie, target.id);
    for (const [threadId, id, contact] of [
      ['opaque-first', OPAQUE, first],
      ['opaque-second', OPAQUE_OTHER_CASE, second],
    ] as const) {
      expect(await (await lookup(access, threadId, opaque(id))).json()).toEqual({
        matched: true,
        revisionId: null,
      });
      const imported = (await (
        await snapshot(access, {
          threadId,
          profileUrl: `https://linkedin.com/in/${id}/`,
          expectedRevisionId: null,
          messages: rows('Hello'),
        })
      ).json()) as Imported;
      expect(imported).toMatchObject({ matched: true, created: true });
      expect(await eventContacts(target, imported.eventId)).toEqual([contact]);
    }
    // A thread stays with its contact: the other case is a different profile.
    const swapped = await lookup(access, 'opaque-first', opaque(OPAQUE_OTHER_CASE));
    expect(swapped.status).toBe(409);
    expect(await swapped.json()).toMatchObject({ error: { code: 'thread_contact_changed' } });
  });

  it('never matches an opaque ID in another case, even with one contact', async () => {
    const target = await workspace('Opaque case');
    await addContact(target, linkedin(opaque(OPAQUE)));
    const access = await login(target.owner.cookie, target.id);
    for (const wrong of [OPAQUE_OTHER_CASE, OPAQUE.toLowerCase(), OPAQUE.toUpperCase()]) {
      expect(await (await lookup(access, 'case-thread', opaque(wrong))).json(), wrong).toEqual({
        matched: false,
      });
      expect(
        await (
          await snapshot(access, {
            threadId: 'case-thread',
            profileUrl: opaque(wrong),
            expectedRevisionId: null,
            messages: rows('Hello'),
          })
        ).json(),
        wrong,
      ).toEqual({ matched: false });
    }
    expect(await activity(target)).toEqual([]);
    expect(await (await lookup(access, 'case-thread', opaque(OPAQUE))).json()).toEqual({
      matched: true,
      revisionId: null,
    });
  });

  it('matches vanity handles in any case and Unicode form', async () => {
    const target = await workspace('Vanity case');
    await addContact(target, linkedin('https://www.linkedin.com/in/Dana-COHEN'));
    await addContact(target, {
      name: { first: 'René', last: 'M' },
      ...linkedin(`https://www.linkedin.com/in/${'René_M'.normalize('NFD')}`),
    });
    const access = await login(target.owner.cookie, target.id);
    for (const url of [
      'https://www.linkedin.com/in/dana-cohen',
      'http://IL.LinkedIn.com/in/DANA-cohen/',
      `https://www.linkedin.com/in/${encodeURIComponent('RENÉ_m'.normalize('NFC'))}`,
    ])
      expect(await (await lookup(access, 'vanity-thread', url)).json(), url).toEqual({
        matched: true,
        revisionId: null,
      });
  });

  it('matches only one live shared contact holding an opaque ID', async () => {
    const target = await workspace('Opaque eligibility');
    const access = await login(target.owner.cookie, target.id);
    const check = async (threadId: string) =>
      (await (await lookup(access, threadId, opaque(OPAQUE))).json()) as { matched: boolean };

    // A record private to one person never matches, even as the only holder.
    const shared = await addContact(target, linkedin(opaque(OPAQUE)));
    const [hidden] = await db.owner<{ id: string }[]>`
      insert into records (workspace_id, object_type_id, label, data, private_to_user, created_by, updated_by)
      select workspace_id, object_type_id, label, data, ${target.owner.userId}, created_by, updated_by
      from records where id = ${shared} returning id`;
    await db.owner`
      insert into record_identifiers (workspace_id, record_id, field_id, kind, value, is_claim)
      select workspace_id, ${hidden?.id ?? ''}, field_id, kind, value, is_claim
      from record_identifiers where record_id = ${shared} and kind = 'linkedin'`;
    expect((await check('eligibility')).matched).toBe(true);
    await db.owner`delete from record_identifiers where record_id = ${shared}`;
    expect((await check('eligibility')).matched).toBe(false);

    const contact = await addContact(target, linkedin(opaque(OPAQUE)));
    expect((await check('eligibility')).matched).toBe(true);
    const removed = await app.v1(`/v1/records/${contact}`, {
      cookie: target.owner.cookie,
      workspace: target.id,
      method: 'DELETE',
    });
    expect(removed.status, await removed.clone().text()).toBe(200);
    expect((await check('eligibility')).matched).toBe(false);

    const survivor = await addContact(target, linkedin(opaque(OPAQUE)));
    const duplicate = await addContact(target, linkedin(`linkedin.com/in/${OPAQUE}`));
    expect((await check('eligibility')).matched).toBe(false);
    const merged = await app.v1(`/v1/records/${survivor}/merge`, {
      cookie: target.owner.cookie,
      workspace: target.id,
      method: 'POST',
      body: { recordId: duplicate },
    });
    expect(merged.status, await merged.clone().text()).toBe(200);
    const imported = (await (
      await snapshot(access, {
        threadId: 'eligibility',
        profileUrl: opaque(OPAQUE),
        expectedRevisionId: null,
        messages: rows('Hello'),
      })
    ).json()) as Imported;
    expect(imported).toMatchObject({ matched: true, created: true });
    expect(await eventContacts(target, imported.eventId)).toEqual([survivor]);
  });

  it('rederives lowercased opaque identifiers from the stored links on upgrade', async () => {
    const target = await workspace('Opaque repair');
    const profiles = await app.v1('/v1/schema/changes', {
      cookie: target.owner.cookie,
      workspace: target.id,
      method: 'POST',
      body: {
        operations: [
          {
            op: 'create_field',
            object: 'person',
            field: { name: 'profiles', label: 'Profiles', type: 'links' },
          },
        ],
      },
    });
    expect(((await profiles.json()) as { status: string }).status).toBe('applied');
    const escapedId = 'ACoAASynthEscapedIdZx98765';
    const escapedTwinId = 'ACoAASynthEscapedTwinIdRs78Tu';
    const portId = 'ACoAASynthDefaultPortIdGh34Jk';
    const queryId = 'ACoAASynthQueryTrapIdMn56Op';
    const deletedId = 'ACoAASynthDeletedIdPq4321Lm';
    const otherFieldId = 'ACoAASynthOtherFieldIdAb12Cd';
    const malformedId = 'ACoAASynthMalformedIdVw90Xy';
    const vanityTwin = OPAQUE.toLowerCase();
    const person = (first: string, values: Record<string, unknown>) =>
      addContact(target, { name: { first, last: 'Synthetic' }, ...values });
    const links = (...urls: string[]) => ({
      linkedinUrl: { primary: { url: urls[0] }, additional: urls.slice(1).map((url) => ({ url })) },
    });

    const first = await addContact(target, linkedin(opaque(OPAQUE)));
    const second = await person('Second', {
      ...links(`HTTP://IL.LINKEDIN.COM/in/${OPAQUE_OTHER_CASE}/?trk=x#about`, opaque(vanityTwin)),
      profiles: { primary: { url: opaque(otherFieldId) }, additional: [] },
    });
    const escaped = await person(
      'Escaped',
      links(`https://www.linkedin.com/in/%41${escapedId.slice(1)}`),
    );
    // An escaped vanity handle that lowercases to the same value as the opaque ID beside it.
    const escapedTwin = await person(
      'Twin',
      links(
        opaque(escapedTwinId),
        `https://www.linkedin.com/in/%61${escapedTwinId.slice(1).toLowerCase()}`,
      ),
    );
    const port = await person('Port', links(`https://linkedin.com:443/in/${portId}`));
    // A query string never makes a profile: only the vanity link derives an identifier.
    const query = await person(
      'Query',
      links(opaque(queryId.toLowerCase()), `https://linkedin.com/IN/ignored?next=/in/${queryId}`),
    );
    const malformed = await person('Malformed', links(opaque(malformedId)));
    const deleted = await person('Deleted', links(opaque(deletedId)));
    expect(
      (
        await app.v1(`/v1/records/${deleted}`, {
          cookie: target.owner.cookie,
          workspace: target.id,
          method: 'DELETE',
        })
      ).status,
    ).toBe(200);
    const derived = await linkedInIdentifiers(target);
    expect(derived.map((r) => r.value).sort()).toEqual(
      [
        OPAQUE,
        OPAQUE_OTHER_CASE,
        vanityTwin,
        otherFieldId,
        escapedId,
        escapedTwinId,
        escapedTwinId.toLowerCase(),
        portId,
        queryId.toLowerCase(),
        malformedId,
        deletedId,
      ].sort(),
    );

    // Recreate what the lowercasing canonicalizer stored: one row per lowercase slug.
    await db.owner`delete from record_identifiers a using record_identifiers b
      where a.workspace_id=${target.id} and a.kind='linkedin' and b.kind='linkedin'
        and b.record_id=a.record_id and b.field_id=a.field_id and b.id<>a.id
        and b.value=lower(a.value) and a.value<>lower(a.value)`;
    await db.owner`update record_identifiers set value=lower(value)
      where workspace_id=${target.id} and kind='linkedin'`;
    // A stored value no write accepts: its row must not gain an exact match.
    await db.owner`update records r set data = jsonb_set(r.data, array[f.key],
        jsonb_build_object('primary', jsonb_build_array(r.data -> f.key -> 'primary'), 'additional', '[]'::jsonb))
      from fields f where r.id=${malformed} and f.workspace_id=r.workspace_id and f.key is not null
        and f.id = (select field_id from record_identifiers where record_id=${malformed} and kind='linkedin')`;
    const access = await login(target.owner.cookie, target.id);
    expect(await (await lookup(access, 'repair-first', opaque(OPAQUE))).json()).toEqual({
      matched: false,
    });
    // Both contacts now share one lowercase identifier: ambiguous.
    expect(await (await lookup(access, 'repair-lower', opaque(vanityTwin))).json()).toEqual({
      matched: false,
    });

    const rederive = () => rebuildLinkedInIdentifiers(db.connect({ max: 1 }));
    // Competing boots: one rederives, the others return at once or find nothing left.
    const counts = await Promise.all([rederive(), rederive(), rederive()]);
    expect(counts.reduce((a, b) => a + b)).toBe(7);
    const repaired = await linkedInIdentifiers(target);
    // Every field now holds what its stored links derive; the malformed one keeps its old row.
    expect(repaired.filter((r) => r.record_id !== malformed)).toEqual(
      derived.filter((r) => r.record_id !== malformed),
    );
    expect(repaired.filter((r) => r.record_id === malformed).map((r) => r.value)).toEqual([
      malformedId.toLowerCase(),
    ]);
    expect(await rederive()).toBe(0);
    expect(await linkedInIdentifiers(target)).toEqual(repaired);

    for (const [threadId, url, contact] of [
      ['repair-first', opaque(OPAQUE), first],
      ['repair-second', opaque(OPAQUE_OTHER_CASE), second],
      ['repair-lower', opaque(vanityTwin), second],
      ['repair-escaped', opaque(escapedId), escaped],
      ['repair-twin', opaque(escapedTwinId), escapedTwin],
      ['repair-twin-lower', opaque(escapedTwinId.toLowerCase()), escapedTwin],
      ['repair-port', opaque(portId), port],
      ['repair-query-lower', opaque(queryId.toLowerCase()), query],
      ['repair-query', opaque(queryId), null],
      ['repair-malformed', opaque(malformedId), null],
      ['repair-deleted', opaque(deletedId), null],
    ] as const) {
      const imported = (await (
        await snapshot(access, {
          threadId,
          profileUrl: url,
          expectedRevisionId: null,
          messages: rows('Hello'),
        })
      ).json()) as Imported | { matched: false };
      if (!contact) expect(imported, threadId).toEqual({ matched: false });
      else
        expect(await eventContacts(target, (imported as Imported).eventId), threadId).toEqual([
          contact,
        ]);
    }
  });

  it('replays a capture whose receipt was stored before opaque IDs kept their case', async () => {
    const target = await workspace('Opaque receipts');
    await addContact(target, linkedin(opaque(OPAQUE)));
    const access = await login(target.owner.cookie, target.id);
    const capture = {
      threadId: 'receipt-thread',
      profileUrl: opaque(OPAQUE),
      captureId: randomUUID(),
      expectedRevisionId: null,
      messages: rows('Hello'),
    };
    const first = (await (await snapshot(access, capture)).json()) as Imported;
    expect(first).toMatchObject({ matched: true, created: true });
    // The hash a receipt got when the profile slug was lowercased.
    const legacy = requestHash({
      threadId: capture.threadId,
      profile: OPAQUE.toLowerCase(),
      expectedRevisionId: null,
      truncated: false,
      messages: capture.messages.map((m) => ({
        text: m.text,
        sender: m.sender,
        displayedAt: m.displayedAt,
        occurredAt: null,
        approximateOccurredAt: null,
      })),
    });
    const [receipt] = await db.owner<{ request_hash: string }[]>`
      select request_hash from linkedin_receipts where capture_id=${capture.captureId}`;
    expect(receipt?.request_hash).toBe(legacy);
    expect(await (await snapshot(access, capture)).json()).toEqual(first);
    const changed = await snapshot(access, { ...capture, messages: rows('Changed') });
    expect(changed.status).toBe(409);
    expect(await changed.json()).toMatchObject({ error: { code: 'capture_id_conflict' } });
  });

  it('indexes existing profile values when a workspace binds its LinkedIn field', async () => {
    const target = await workspace('Late binding', 'starter');
    const schema = await app.v1('/v1/schema/changes', {
      cookie: target.owner.cookie,
      workspace: target.id,
      method: 'POST',
      body: {
        operations: [
          {
            op: 'create_field',
            object: 'person',
            field: { name: 'profiles', label: 'Profiles', type: 'links' },
          },
        ],
      },
    });
    expect(((await schema.json()) as { status: string }).status).toBe('applied');
    await addContact(target, {
      profiles: { primary: { url: 'https://www.linkedin.com/in/dana-cohen' }, additional: [] },
    });
    // Drop the derived rows, as values written before LinkedIn identifiers existed.
    await db.owner`delete from record_identifiers where workspace_id=${target.id} and kind='linkedin'`;
    const bind = await app.v1('/v1/schema/changes', {
      cookie: target.owner.cookie,
      workspace: target.id,
      method: 'POST',
      body: {
        operations: [],
        workspaceBindings: {
          contact: { object: 'person', emails: 'emails', phones: 'phones', linkedin: 'profiles' },
          conversation: { object: 'conversation', notes: 'notes' },
        },
      },
    });
    expect(((await bind.json()) as { status: string }).status).toBe('applied');
    const access = await login(target.owner.cookie, target.id);
    expect(await (await lookup(access, 'late-thread')).json()).toEqual({
      matched: true,
      revisionId: null,
    });
  });

  it('seeds, extends both ends and orders the thread by position', async () => {
    const target = await workspace('Transcript');
    const contact = await addContact(target, linkedin(profileUrl));
    const access = await login(target.owner.cookie, target.id);
    const threadId = 'transcript-thread';

    const seeded = (await (
      await snapshot(access, { threadId, expectedRevisionId: null, messages: rows('B', 'C') })
    ).json()) as Imported;
    expect(seeded).toMatchObject({ matched: true, created: true });
    expect(await (await lookup(access, threadId)).json()).toEqual({
      matched: true,
      revisionId: seeded.revisionId,
    });

    const contained = (await (
      await snapshot(access, {
        threadId,
        expectedRevisionId: seeded.revisionId,
        messages: rows('C'),
      })
    ).json()) as Imported;
    expect(contained).toEqual({ ...seeded, created: false });

    const both = (await (
      await snapshot(access, {
        threadId,
        expectedRevisionId: seeded.revisionId,
        messages: rows('A', 'B', 'C', 'D'),
      })
    ).json()) as Imported;
    expect(both.created).toBe(true);
    expect(both.revisionId).not.toBe(seeded.revisionId);

    const prepended = (await (
      await snapshot(access, {
        threadId,
        expectedRevisionId: both.revisionId,
        messages: [{ text: 'Older', sender: 'Dana Cohen' }, ...rows('A', 'B')],
      })
    ).json()) as Imported;
    expect(prepended.created).toBe(true);
    expect(prepended.eventId).toBe(both.eventId);

    const transcript = await content(target, seeded.eventId);
    expect(transcript.texts).toEqual([
      'Dana Cohen\nOlder',
      'Dana Cohen · Today\nA',
      'Dana Cohen · Today\nB\n\nDana Cohen · Today\nC',
      'Dana Cohen · Today\nD',
    ]);
    expect(transcript.ids[2]).toBe(seeded.eventId);
    // Activity shows the thread once, through its newest delta by position.
    expect((await activity(target)).map((e) => e.id)).toEqual([both.eventId]);
    const links = await db.owner<{ record_id: string }[]>`
      select distinct l.record_id from event_links l join event_records e
        on e.workspace_id=l.workspace_id and e.record_id=l.event_id
      where e.workspace_id=${target.id} and e.channel='linkedin'`;
    expect(links).toEqual([{ record_id: contact }]);
  });

  it('skips clipped, disjoint and ambiguous windows without writing', async () => {
    const target = await workspace('Skips');
    await addContact(target, linkedin(profileUrl));
    const access = await login(target.owner.cookie, target.id);
    const threadId = 'skip-thread';
    const truncated = await snapshot(access, {
      threadId,
      expectedRevisionId: null,
      messages: rows('A'),
      truncated: true,
    });
    expect(await truncated.json()).toEqual({ matched: true, skipped: 'truncated' });
    const seeded = (await (
      await snapshot(access, { threadId, expectedRevisionId: null, messages: rows('A', 'B') })
    ).json()) as Imported;
    for (const messages of [rows('X', 'Y'), rows('B', 'Z'), rows('A', 'Q', 'B')])
      expect(
        await (
          await snapshot(access, { threadId, expectedRevisionId: seeded.revisionId, messages })
        ).json(),
      ).toEqual({ matched: true, skipped: 'unresolved_overlap' });
    expect(await activity(target)).toHaveLength(1);
    const invalid = await snapshot(access, {
      threadId,
      expectedRevisionId: seeded.revisionId,
      messages: [{ text: '   ' }],
    });
    expect(invalid.status).toBe(400);
  });

  it('replays receipts, refuses reused capture IDs and stale heads', async () => {
    const target = await workspace('Receipts');
    await addContact(target, linkedin(profileUrl));
    const access = await login(target.owner.cookie, target.id);
    const threadId = 'receipt-thread';
    const captureId = randomUUID();
    const first = { threadId, expectedRevisionId: null, messages: rows('A', 'B'), captureId };
    const seeded = (await (await snapshot(access, first)).json()) as Imported;
    const next = (await (
      await snapshot(access, {
        threadId,
        expectedRevisionId: seeded.revisionId,
        messages: rows('A', 'B', 'C'),
      })
    ).json()) as Imported;
    // The head moved on; the lost response of the first capture still replays.
    expect(await (await snapshot(access, first)).json()).toEqual(seeded);
    const reused = await snapshot(access, { ...first, messages: rows('A', 'B', 'X') });
    expect(reused.status).toBe(409);
    expect(await reused.json()).toMatchObject({ error: { code: 'capture_id_conflict' } });
    const stale = await snapshot(access, {
      threadId,
      expectedRevisionId: seeded.revisionId,
      messages: rows('B', 'C', 'D'),
    });
    expect(stale.status).toBe(409);
    expect(await stale.json()).toMatchObject({ error: { code: 'source_revision_conflict' } });
    expect(next.created).toBe(true);

    // A skipped first capture keeps its receipt too.
    const clipped = {
      threadId: 'clipped-thread',
      expectedRevisionId: null,
      messages: rows('A'),
      captureId: randomUUID(),
      truncated: true,
    };
    expect(await (await snapshot(access, clipped)).json()).toEqual({
      matched: true,
      skipped: 'truncated',
    });
    const unclipped = await snapshot(access, { ...clipped, truncated: false });
    expect(unclipped.status).toBe(409);
    expect(await unclipped.json()).toMatchObject({ error: { code: 'capture_id_conflict' } });

    const fine = await snapshot(access, {
      threadId: 'precision-thread',
      expectedRevisionId: null,
      messages: [{ text: 'A', occurredAt: '2026-12-01T10:00:00.000111Z' }],
    });
    expect(fine.status).toBe(400);
  });

  it('serializes captures racing one head and retries of one capture', async () => {
    const target = await workspace('Races');
    await addContact(target, linkedin(profileUrl));
    const access = await login(target.owner.cookie, target.id);
    const threadId = 'race-thread';
    const seeded = (await (
      await snapshot(access, { threadId, expectedRevisionId: null, messages: rows('A', 'B') })
    ).json()) as Imported;
    const racing = await Promise.all(
      [rows('A', 'B', 'C'), rows('A', 'B', 'D')].map((messages) =>
        snapshot(access, { threadId, expectedRevisionId: seeded.revisionId, messages }),
      ),
    );
    expect(racing.map((r) => r.status).sort()).toEqual([200, 409]);

    const retry = {
      threadId: 'retry-thread',
      expectedRevisionId: null,
      messages: rows('A', 'B'),
      captureId: randomUUID(),
    };
    const retries = await Promise.all([snapshot(access, retry), snapshot(access, retry)]);
    const [a, b] = await Promise.all(retries.map((r) => r.json()));
    expect(a).toEqual(b);
    const [deltas] = await db.owner<{ count: number }[]>`
      select count(*)::int as count from linkedin_deltas d
      join linkedin_threads t on t.id=d.thread_id where t.provider_thread_id='retry-thread'`;
    expect(deltas?.count).toBe(1);
  });

  it('keeps members’ threads apart and blocks a changed contact', async () => {
    const target = await workspace('Members');
    await addContact(target, linkedin(profileUrl));
    const [row] = await db.owner<{ organization_id: string }[]>`
      select organization_id from workspaces where id=${target.id}`;
    const email = 'linkedin-editor@example.test';
    const editor = await app.signIn({ email });
    await setOrganizationMember(db.owner, {
      organization: row?.organization_id ?? '',
      email,
      role: 'member',
    });
    await setWorkspaceMember(db.owner, { workspace: target.id, email, role: 'editor' });
    const threadId = 'shared-thread';
    for (const access of [
      await login(target.owner.cookie, target.id),
      await login(editor.cookie, target.id),
    ])
      expect(
        await (
          await snapshot(access, { threadId, expectedRevisionId: null, messages: rows('A', 'B') })
        ).json(),
      ).toMatchObject({ matched: true, created: true });
    expect(await activity(target)).toHaveLength(2);

    const access = await login(target.owner.cookie, target.id);
    await addContact(target, {
      name: { first: 'Lee', last: 'Other' },
      ...linkedin('https://www.linkedin.com/in/lee-other'),
    });
    const changed = await lookup(access, threadId, 'https://www.linkedin.com/in/lee-other');
    expect(changed.status).toBe(409);
    expect(await changed.json()).toMatchObject({ error: { code: 'thread_contact_changed' } });
  });

  it('deletes the whole thread and tombstones it, even racing an import', async () => {
    const target = await workspace('Deletion');
    await addContact(target, linkedin(profileUrl));
    const access = await login(target.owner.cookie, target.id);
    const threadId = 'delete-thread';
    const captureId = randomUUID();
    const first = { threadId, expectedRevisionId: null, messages: rows('A', 'B'), captureId };
    const seeded = (await (await snapshot(access, first)).json()) as Imported;
    const grown = (await (
      await snapshot(access, {
        threadId,
        expectedRevisionId: seeded.revisionId,
        messages: rows('A', 'B', 'C'),
      })
    ).json()) as Imported;

    // Delete the older delta while the next import races it.
    const [deleted, raced] = await Promise.all([
      app.v1(`/v1/events/${seeded.eventId}`, {
        cookie: target.owner.cookie,
        workspace: target.id,
        method: 'DELETE',
      }),
      snapshot(access, {
        threadId,
        expectedRevisionId: grown.revisionId,
        messages: rows('B', 'C', 'D'),
      }),
    ]);
    expect(deleted.status).toBe(200);
    expect([200, 409]).toContain(raced.status);
    const live = await db.owner<{ id: string }[]>`
      select r.id from linkedin_deltas d join records r on r.id=d.event_id
      where d.workspace_id=${target.id} and r.deleted_at is null`;
    expect(live).toEqual([]);
    expect(await activity(target)).toEqual([]);

    for (const response of [await lookup(access, threadId), await snapshot(access, first)]) {
      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({ error: { code: 'source_retracted' } });
    }
    // The tombstone still answers once the contact no longer has the profile.
    const [contact] = await db.owner<{ id: string }[]>`
      select record_id as id from record_identifiers
      where workspace_id=${target.id} and kind='linkedin'`;
    const cleared = await app.v1(`/v1/records/${contact?.id}`, {
      cookie: target.owner.cookie,
      workspace: target.id,
      method: 'PATCH',
      body: { values: { linkedinUrl: null } },
    });
    expect(cleared.status, await cleared.clone().text()).toBe(200);
    for (const response of [await lookup(access, threadId), await snapshot(access, first)]) {
      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({ error: { code: 'source_retracted' } });
    }
  });

  it('deletes the whole thread when a cascade reaches one delta', async () => {
    const target = await workspace('Cascade');
    await addContact(target, linkedin(profileUrl));
    const schema = await app.v1('/v1/schema/changes', {
      cookie: target.owner.cookie,
      workspace: target.id,
      method: 'POST',
      body: {
        operations: [
          {
            op: 'create_field',
            object: 'conversation',
            field: {
              name: 'account',
              label: 'Account',
              type: 'relation',
              settings: {
                targetObject: 'company',
                inverseField: 'conversations',
                onDelete: 'cascade',
              },
            },
          },
        ],
      },
    });
    expect(((await schema.json()) as { status: string }).status).toBe('applied');
    const access = await login(target.owner.cookie, target.id);
    const threadId = 'cascade-thread';
    const seeded = (await (
      await snapshot(access, { threadId, expectedRevisionId: null, messages: rows('A', 'B') })
    ).json()) as Imported;
    await snapshot(access, {
      threadId,
      expectedRevisionId: seeded.revisionId,
      messages: rows('A', 'B', 'C'),
    });
    const company = await app.v1('/v1/objects/company/records', {
      cookie: target.owner.cookie,
      workspace: target.id,
      method: 'POST',
      body: { values: { name: 'Acme' } },
    });
    expect(company.status).toBe(201);
    const companyId = ((await company.json()) as { id: string }).id;
    const linked = await app.v1(`/v1/records/${seeded.eventId}`, {
      cookie: target.owner.cookie,
      workspace: target.id,
      method: 'PATCH',
      body: { values: { account: companyId } },
    });
    expect(linked.status, await linked.clone().text()).toBe(200);
    // The preview counts the whole conversation the cascade reaches, not one delta.
    for (const [path, init] of [
      [`/v1/records/${companyId}/delete-impact`, {}],
      ['/v1/records/delete-impact', { method: 'POST', body: { ids: [companyId] } }],
    ] as const) {
      const impact = await app.v1(path, {
        cookie: target.owner.cookie,
        workspace: target.id,
        ...init,
      });
      expect(impact.status, await impact.clone().text()).toBe(200);
      expect(((await impact.json()) as { records: unknown }).records).toEqual([
        { object: 'conversation', count: 2 },
      ]);
    }
    const deleted = await app.v1(`/v1/records/${companyId}`, {
      cookie: target.owner.cookie,
      workspace: target.id,
      method: 'DELETE',
    });
    expect(deleted.status, await deleted.clone().text()).toBe(200);
    const live = await db.owner<{ id: string }[]>`
      select r.id from linkedin_deltas d join records r on r.id=d.event_id
      where d.workspace_id=${target.id} and r.deleted_at is null`;
    expect(live).toEqual([]);
    expect((await lookup(access, threadId)).status).toBe(409);
  });

  it('deletes a whole thread with its event type, even parts moved to another type', async () => {
    const target = await workspace('Type deletion');
    await addContact(target, linkedin(profileUrl));
    const created = await app.v1('/v1/schema/changes', {
      cookie: target.owner.cookie,
      workspace: target.id,
      method: 'POST',
      body: {
        operations: [
          {
            op: 'create_object',
            object: {
              nameSingular: 'archivedChat',
              namePlural: 'archivedChats',
              labelSingular: 'Archived chat',
              labelPlural: 'Archived chats',
              class: 'event',
              fields: [],
            },
          },
        ],
      },
    });
    expect(((await created.json()) as { status: string }).status).toBe('applied');
    const access = await login(target.owner.cookie, target.id);
    const threadId = 'type-thread';
    const seeded = (await (
      await snapshot(access, { threadId, expectedRevisionId: null, messages: rows('A', 'B') })
    ).json()) as Imported;
    const newest = (await (
      await snapshot(access, {
        threadId,
        expectedRevisionId: seeded.revisionId,
        messages: rows('A', 'B', 'C'),
      })
    ).json()) as Imported;
    const moved = await app.v1('/v1/events/move', {
      cookie: target.owner.cookie,
      workspace: target.id,
      method: 'POST',
      body: {
        from: 'conversation',
        to: 'archivedChat',
        events: [newest.eventId],
        drop: ['medium'],
      },
    });
    expect(moved.status, await moved.clone().text()).toBe(200);
    const removed = await app.v1('/v1/schema/changes', {
      cookie: target.owner.cookie,
      workspace: target.id,
      method: 'POST',
      body: { operations: [{ op: 'delete_object', object: 'archivedChat' }] },
    });
    expect(removed.status, await removed.clone().text()).toBe(200);
    const live = await db.owner<{ id: string }[]>`
      select r.id from linkedin_deltas d join records r on r.id=d.event_id
      where d.workspace_id=${target.id} and r.deleted_at is null`;
    expect(live).toEqual([]);
    expect((await lookup(access, threadId)).status).toBe(409);
  });

  it('pages and searches a long thread by position, not time', async () => {
    const target = await workspace('Long thread');
    await addContact(target, linkedin(profileUrl));
    const access = await login(target.owner.cookie, target.id);
    const threadId = 'long-thread';
    // Each capture prepends one older message, dated later than the one before,
    // so time order is the reverse of thread order.
    let window = rows('M0', 'M1');
    let head: string | null = null;
    const ids: string[] = [];
    for (let i = 0; i < 6; i++) {
      const time = new Date(Date.UTC(2026, 0, 1 + i)).toISOString();
      window = [{ text: `Older ${i}`, sender: 'Dana Cohen', occurredAt: time }, ...window];
      const result = (await (
        await snapshot(access, { threadId, expectedRevisionId: head, messages: window.slice(0, 3) })
      ).json()) as Imported;
      expect(result.created, JSON.stringify(result)).toBe(true);
      head = result.revisionId;
      ids.push(result.eventId);
    }
    const first = ids[0] ?? '';
    // Every capture returns the newest delta by position: the first one, M0 M1.
    expect(new Set(ids)).toEqual(new Set([first]));
    const transcript = await content(target, first);
    expect(transcript.texts.map((t) => t.split('\n')[1])).toEqual([
      'Older 5',
      'Older 4',
      'Older 3',
      'Older 2',
      'Older 1',
      'Older 0',
    ]);
    expect(transcript.ids.at(-1)).toBe(first);
    const read = await app.v1(`/v1/events/${first}`, {
      cookie: target.owner.cookie,
      workspace: target.id,
    });
    expect(await read.json()).toMatchObject({ event: { linkedInSync: true } });
    const search = await app.v1('/v1/search', {
      cookie: target.owner.cookie,
      workspace: target.id,
      method: 'POST',
      body: { query: 'Older' },
    });
    expect(search.status).toBe(200);
    const events = ((await search.json()) as { events: { id: string }[] }).events;
    expect(events.map((e) => e.id)).toEqual([first]);
  });
});
