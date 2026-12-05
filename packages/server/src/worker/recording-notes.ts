import type { RecordingNotesError, RecordingSpeaker } from '@retainer/shared';
import { z } from 'zod';
import type { Sql } from '../db/client.js';
import { RECORDER_ACTOR_PREFIX } from '../db/recorder.js';
import { inWorkspace, type Tx } from '../db/tx.js';
import { AppError } from '../errors.js';
import { matchEmails } from '../memory/event-links.js';
import { addEventLinks, currentFact } from '../memory/events.js';
import { planRemember, rememberFact } from '../memory/facts.js';
import { lockPerson } from '../memory/profiles.js';
import { lockRow } from '../recordings/moves.js';
import {
  configuredNotesField,
  personMapping,
  readNotesSettings,
} from '../recordings/notes-settings.js';
import type { RecordingRow } from '../recordings/types.js';
import { withWrite } from '../records/service.js';
import { prepareValues } from '../records/values.js';
import { insertRecord, lockRecord, type WriteContext, writeFields } from '../records/write.js';
import type { FieldState } from '../schema/types.js';
import {
  checkNotesAnswer,
  type NotesAnswer,
  NotesFailure,
  type NotesKeys,
} from './notes-answer.js';
import {
  buildNotesContext,
  leftWorkspace,
  notesCaller,
  recorderId,
  recorderPerson,
} from './notes-context.js';
import type { NotesModel } from './notes-model.js';

export const NOTES_LEASE_SECONDS = 900;
const CALL_TIMEOUT_MS = 600_000;
const RETRY_MINUTES = [1, 10];
export const notesJobSchema = z.strictObject({
  workspaceId: z.uuid(),
  id: z.uuid(),
  fence: z.string().regex(/^\d+$/),
});
export type NotesJob = z.infer<typeof notesJobSchema>;
type RunReport = {
  at: string;
  model: string;
  loaded: string[];
  omitted: string[];
  keys: string[];
  usage: { input: number; output: number };
};
type Saved = { answer: NotesAnswer; keys: NotesKeys; report: RunReport };
type Timing = { day: number; month: number; next_day: Date; next_month: Date; today: string };

export class RecordingNotesWorker {
  constructor(
    private readonly sql: Sql,
    private readonly model: NotesModel,
    private readonly options: {
      model: string;
      perDay: number;
      perMonth: number;
      timeoutMs?: number;
    },
  ) {}

  async run(job: NotesJob, signal?: AbortSignal) {
    try {
      const row = await inWorkspace(this.sql, job.workspaceId, async (tx) => {
        const [row] = await tx<RecordingRow[]>`update recordings set notes_started_fence=fence
          where id=${job.id} and notes_status='pending' and fence=${job.fence}
            and lease_until>clock_timestamp() and notes_started_fence is distinct from fence returning *`;
        return row;
      });
      if (!row) return;
      let saved = row.notes_answer as Saved | null;
      if (!saved) {
        if (!(await this.eligible(job))) return;
        const prepared = await buildNotesContext(this.sql, job.workspaceId, row);
        const attempt = await this.reserve(job);
        if (!attempt) return;
        try {
          const timeout = AbortSignal.timeout(this.options.timeoutMs ?? CALL_TIMEOUT_MS);
          const result = await this.model(
            {
              workspaceId: job.workspaceId,
              recordingId: job.id,
              attempt,
              context: prepared.context,
            },
            signal ? AbortSignal.any([signal, timeout]) : timeout,
          );
          saved = {
            answer: checkNotesAnswer(result.output, prepared.keys, prepared.transcript),
            keys: prepared.keys,
            report: {
              at: new Date().toISOString(),
              model: this.options.model,
              loaded: prepared.loaded,
              omitted: prepared.omitted,
              keys: [
                ...Object.keys(prepared.keys.records),
                ...Object.keys(prepared.keys.guests),
                ...Object.keys(prepared.keys.facts),
              ],
              usage: result.usage,
            },
          };
        } catch (error) {
          const reason = error instanceof NotesFailure ? error.reason : 'model';
          await inWorkspace(this.sql, job.workspaceId, async (tx) => {
            if (signal?.aborted) {
              // The call may have reached the provider, so it still counts against quota.
              await tx`update recordings set notes_attempts=notes_attempts-1,lease_until=null,
                due_at=clock_timestamp() where id=${job.id} and fence=${job.fence}
                and notes_status='pending' and lease_until>clock_timestamp()`;
              return;
            }
            await failAttempt(tx, job, attempt, reason);
          });
          return;
        }
        const persisted = await inWorkspace(
          this.sql,
          job.workspaceId,
          (tx) => tx`
          update recordings set notes_answer=${tx.json(saved as Parameters<Tx['json']>[0])}
          where id=${job.id} and fence=${job.fence} and notes_status='pending'
            and lease_until>clock_timestamp() returning id`,
        );
        if (persisted.length === 0) return;
      }
      await this.publish(job, saved);
    } catch (error) {
      await inWorkspace(
        this.sql,
        job.workspaceId,
        (tx) => tx`
        update recordings set lease_until=null,due_at=clock_timestamp()+interval '60 seconds'
        where id=${job.id} and fence=${job.fence} and notes_status='pending'`,
      );
      throw error;
    }
  }

  private eligible(job: NotesJob) {
    return withWrite(this.sql, notesCaller(job.workspaceId), async (tx, context) => {
      const row = await heldNotes(tx, job);
      if (!row) return false;
      const [event] = await tx<{ object_type_id: string }[]>`select object_type_id from records
        where id=${row.event_id} and deleted_at is null`;
      const settings = await readNotesSettings(tx, true);
      if (!event || !settings.notes_enabled || !row.turns?.length) {
        await finish(tx, job, 'off');
        return false;
      }
      if (!configuredNotesField(context.schema, settings, event.object_type_id)) {
        await finish(tx, job, 'failed', 'write');
        return false;
      }
      return true;
    });
  }

  private reserve(job: NotesJob) {
    return inWorkspace(this.sql, job.workspaceId, async (tx) => {
      const row = await heldNotes(tx, job);
      if (!row) return;
      if (row.notes_attempts >= 3) {
        await finish(tx, job, 'failed', 'model');
        return;
      }
      await tx`select pg_advisory_xact_lock(21092::int4,hashtext(${job.workspaceId}))`;
      const [cap] = await tx<
        Timing[]
      >`with utc as (select clock_timestamp() at time zone 'UTC' as t)
        select t::date::text as today, ((t::date+1)::timestamp at time zone 'UTC') as next_day,
          ((date_trunc('month',t)+interval '1 month') at time zone 'UTC') as next_month,
          coalesce((select count from recording_notes_days where day=t::date),0)::int as day,
          (select coalesce(sum(count),0)::int from recording_notes_days where day>=date_trunc('month',t)::date) as month
        from utc`;
      if (!cap) throw new Error('notes quota clock unavailable');
      const reset =
        cap.month >= this.options.perMonth
          ? cap.next_month
          : cap.day >= this.options.perDay
            ? cap.next_day
            : null;
      if (reset) {
        await tx`update recordings set due_at=${reset},lease_until=null where id=${job.id}`;
        return;
      }
      await tx`insert into recording_notes_days(workspace_id,day,count)
        values(${job.workspaceId},${cap.today}::date,1)
        on conflict(workspace_id,day) do update set count=recording_notes_days.count+1`;
      await tx`update recordings set notes_attempts=notes_attempts+1 where id=${job.id}`;
      return row.notes_attempts + 1;
    });
  }

  private async publish(job: NotesJob, saved: Saved) {
    const caller = notesCaller(
      job.workspaceId,
      saved.keys.recorder ? recorderPerson(saved.keys.recorder, '') : undefined,
    );
    try {
      await withWrite(this.sql, caller, async (tx, context) => {
        if (caller.person)
          await lockPerson(tx, { workspaceId: job.workspaceId, person: caller.person });
        // Event deletion takes the event lock before erasing its recording.
        const [ref] = await tx<
          { event_id: string }[]
        >`select event_id from recordings where id=${job.id}`;
        const [event] = ref
          ? await tx<{ id: string; object_type_id: string }[]>`
          select id,object_type_id from records where id=${ref.event_id} and deleted_at is null for no key update`
          : [];
        const row = await heldNotes(tx, job);
        if (!row) return;
        const settings = await readNotesSettings(tx, true);
        if (!event || !settings.notes_enabled) {
          await finish(tx, job, 'off');
          return;
        }
        if (saved.keys.recorder && recorderId(row) !== saved.keys.recorder)
          throw new AppError(403, 'not_a_member', 'original recorder access changed');
        const field = configuredNotesField(context.schema, settings, event.object_type_id);
        const object = context.schema.objectsById.get(event.object_type_id);
        if (!field || !object?.core) {
          await finish(tx, job, 'failed', 'write');
          return;
        }
        const people = await writeGuests(
          tx,
          context,
          row,
          event.id,
          saved,
          personMapping(settings, context.schema),
        );
        const speakers: Record<string, RecordingSpeaker> = { ...row.speakers };
        const labels = new Set(row.turns?.map((turn) => turn.speaker));
        for (const { label, person } of saved.answer.speakers) {
          if (!labels.has(label) || Object.hasOwn(speakers, label)) continue;
          const target = saved.keys.records[person] ?? people.links[person];
          if (target) {
            const [live] =
              await tx`select 1 from records where id=${target} and deleted_at is null and private_to_user is null`;
            if (live) speakers[label] = { recordId: target };
          } else if (person === 'recorder' && row.actor.name)
            speakers[label] = {
              name: row.actor.name.startsWith(RECORDER_ACTOR_PREFIX)
                ? row.actor.name.slice(RECORDER_ACTOR_PREFIX.length)
                : row.actor.name,
            };
        }
        const record = await lockRecord(tx, job.workspaceId, event.id);
        const writes = new Map<FieldState, unknown>([[field, saved.answer.notes]]);
        if (row.source !== 'call' && saved.answer.summary && !record.data[object.core.summary.key])
          writes.set(object.core.summary, saved.answer.summary);
        const status = await writeFields(tx, context, object, record, writes);
        if (status[field.name] !== 'applied')
          throw new AppError(422, 'notes_write', 'notes field write was not applied');
        if (row.title_fallback && row.fallback_title_assertion_id && saved.answer.title) {
          const [winner] =
            await tx`select 1 from field_assertions where id=${row.fallback_title_assertion_id}
            and record_id=${event.id} and field_id=${object.core.title.id ?? null} and status='active'`;
          if (winner)
            await writeFields(
              tx,
              { ...context, actor: row.actor },
              object,
              record,
              new Map([[object.core.title, saved.answer.title]]),
            );
        }
        const facts = await writeFacts(tx, context, event.id, saved, people.links);
        if (!field.id) throw new Error('notes field has no database ID');
        await tx`update recordings set notes_status='ready',notes_field_id=${field.id},
          notes_answer=null,notes_run=${tx.json({ ...saved.report, people: people.created, facts })},
          speakers=${tx.json(speakers)},lease_until=null,updated_at=clock_timestamp() where id=${job.id}`;
      });
    } catch (error) {
      if (leftWorkspace(error)) {
        await inWorkspace(
          this.sql,
          job.workspaceId,
          (tx) => tx`
          update recordings set notes_answer=null,lease_until=null,due_at=clock_timestamp()
          where id=${job.id} and fence=${job.fence} and notes_status='pending'`,
        );
      } else if (error instanceof AppError && error.status < 500) {
        await inWorkspace(this.sql, job.workspaceId, (tx) => finish(tx, job, 'failed', 'write'));
      } else throw error;
    }
  }
}

async function heldNotes(tx: Tx, job: NotesJob) {
  const row = await lockRow(tx, job.id);
  if (!row || row.notes_status !== 'pending' || String(row.fence) !== job.fence) return null;
  const [valid] =
    await tx`select 1 from recordings where id=${job.id} and lease_until>clock_timestamp()`;
  return valid ? row : null;
}

async function finish(
  tx: Tx,
  job: NotesJob,
  status: 'off' | 'failed',
  error: RecordingNotesError | null = null,
) {
  await tx`update recordings set notes_status=${status},notes_error=${error},notes_answer=null,
    lease_until=null,updated_at=clock_timestamp()
    where id=${job.id} and fence=${job.fence} and notes_status='pending' and lease_until>clock_timestamp()`;
}

async function failAttempt(tx: Tx, job: NotesJob, attempt: number, reason: RecordingNotesError) {
  const delay = RETRY_MINUTES[attempt - 1];
  if (delay === undefined || reason === 'refused') return finish(tx, job, 'failed', reason);
  await tx`update recordings set due_at=clock_timestamp()+${delay}*interval '1 minute',lease_until=null
    where id=${job.id} and fence=${job.fence} and notes_status='pending' and lease_until>clock_timestamp()`;
}

type Person = ReturnType<typeof personMapping>;
async function writeGuests(
  tx: Tx,
  context: WriteContext,
  row: RecordingRow,
  event: string,
  { answer, keys }: Saved,
  person: Person,
) {
  const links: Record<string, string> = {};
  const created: string[] = [];
  const object = person && context.schema.objectsById.get(person.typeId);
  const emailField = person && object && object.fieldsById.get(person.email);
  const nameField = person && object && object.fieldsById.get(person.name);
  if (!person || !object || !emailField || !nameField) return { links, created };
  const candidates = answer.people
    .flatMap((guest) => {
      const email = keys.guests[guest.guest];
      return email && z.email().safeParse(email).success ? [{ ...guest, email }] : [];
    })
    .sort((a, b) => a.email.localeCompare(b.email));
  for (const guest of candidates) {
    await tx`select pg_advisory_xact_lock(21066::int4,hashtext(${JSON.stringify([context.workspaceId, guest.email])}))`;
  }
  for (const guest of candidates) {
    try {
      const result = await tx.savepoint(async (savepoint) => {
        const tx = savepoint as unknown as Tx;
        const [link] = await tx<
          { role: string | null; record_id: string | null; unmatched_reason: string | null }[]
        >`
          select role,record_id,unmatched_reason from event_links where event_id=${event}
            and link='participant' and handle=${guest.email} order by position limit 1`;
        if (!link) return;
        if (link.record_id) return { id: link.record_id, created: false };
        if (link.unmatched_reason !== 'no_match') return;
        const [excluded] = await tx<{ excluded: boolean }[]>`select retainer_notes_excluded_guest(
          ${context.workspaceId},${row.id},${guest.email}) as excluded`;
        if (
          excluded?.excluded ||
          /(?:^room[._-]|@resource\.calendar\.google\.com$)/i.test(guest.email)
        )
          return;
        const matched = (
          await matchEmails(tx, context.workspaceId, context.schema, [guest.email])
        ).get(guest.email);
        if ((matched?.live.length ?? 0) > 1 || (!matched?.live.length && matched?.deleted.length))
          return;
        let id = matched?.live[0];
        const isNew = !id;
        if (!id) {
          const parts = guest.name.trim().split(/\s+/);
          const values: Record<string, unknown> = {
            [emailField.name]: { primary: guest.email, additional: [] },
            [nameField.name]:
              nameField.type === 'full_name'
                ? { first: parts[0] ?? '', last: parts.slice(1).join(' ') }
                : guest.name,
          };
          const company = person.company ? object.fieldsById.get(person.company) : undefined;
          if (company?.type === 'text' && guest.company) values[company.name] = guest.company;
          if (company?.type === 'relation' && guest.company && company.settings.targetObjectId) {
            const target = context.schema.objectsById.get(company.settings.targetObjectId);
            if (target && !target.hidden) {
              const matches = await tx<
                { id: string }[]
              >`select id from records where object_type_id=${target.id}
                and deleted_at is null and private_to_user is null and lower(label)=lower(${guest.company}) limit 2`;
              if (matches.length === 1) values[company.name] = matches[0]?.id;
              else if (!matches.length) {
                const domain = guest.email.split('@').at(-1)?.toLowerCase() ?? '';
                const domains = await tx<
                  { id: string }[]
                >`select distinct r.id from record_identifiers i
                  join records r on r.id=i.record_id and r.object_type_id=${target.id}
                    and r.deleted_at is null and r.private_to_user is null
                  where i.kind='domain' and i.value=${domain} limit 2`;
                if (domains.length === 1) values[company.name] = domains[0]?.id;
              }
            }
          }
          const record = await insertRecord(tx, context, object);
          await writeFields(tx, context, object, record, prepareValues(object, values, 'create'));
          id = record.id;
        }
        await addEventLinks(tx, context, event, {
          participants: [
            { recordId: id, handle: guest.email, ...(link.role ? { role: link.role } : {}) },
          ],
          about: [],
        });
        return { id, created: isNew };
      });
      if (!result) continue;
      links[guest.guest] = result.id;
      if (result.created) created.push(result.id);
    } catch (error) {
      if (!(error instanceof AppError) || error.status >= 500 || leftWorkspace(error)) throw error;
    }
  }
  return { links, created };
}

async function writeFacts(
  tx: Tx,
  context: WriteContext,
  event: string,
  { answer, keys }: Saved,
  people: Record<string, string>,
) {
  const ids: string[] = [];
  for (const fact of answer.facts) {
    const target =
      fact.about === 'workspace' || fact.about === 'me'
        ? fact.about
        : (keys.records[fact.about] ?? people[fact.about]);
    if (!target) continue;
    try {
      const id = await tx.savepoint(async (savepoint) => {
        const sp = savepoint as unknown as Tx;
        const replaces = fact.replaces ? keys.facts[fact.replaces]?.id : undefined;
        const input = {
          text: fact.text,
          source: event,
          ...(fact.quote ? { quote: fact.quote } : {}),
          ...(replaces ? { supersedes: replaces } : {}),
        };
        const plan = await planRemember(sp, context, target, input);
        const destination =
          plan.target.kind === 'record' ? plan.destination : plan.target.profile.id;
        if (destination) {
          const [duplicate] = await sp`select 1 from facts f where record_id=${destination}
            and ${currentFact(sp)} and lower(btrim(f.content))=lower(btrim(${fact.text}))`;
          if (duplicate) return null;
        }
        return (await rememberFact(sp, context, plan, input)).fact.id;
      });
      if (id) ids.push(id);
    } catch (error) {
      if (!(error instanceof AppError) || error.status >= 500 || leftWorkspace(error)) throw error;
    }
  }
  return ids;
}
