import type { Actor, CustomerAgentDefinition, RecordingSpeaker } from '@retainer/shared';
import type { Sql } from '../db/client.js';
import { inWorkspace, lockSchemaShared } from '../db/tx.js';
import { type CustomerEventRow, logCustomerEvent } from '../memory/customer-event.js';
import { storeEventBody } from '../memory/event-bodies.js';
import { move } from './moves.js';
import { enqueueNotes } from './notes-settings.js';
import type { RecordingRow } from './types.js';

type CallEvent = CustomerEventRow & {
  event_id: string | null;
  definition: CustomerAgentDefinition;
};

export async function logCallRecording(
  sql: Sql,
  workspace: string,
  id: string,
  transcriptBody: (turns: NonNullable<RecordingRow['turns']>, id: string) => string,
  fence?: string,
  notes = false,
) {
  return inWorkspace(sql, workspace, async (tx) => {
    await lockSchemaShared(tx, workspace);
    const [call] = await tx<CallEvent[]>`select c.*,v.definition from customer_conversations c
      join customer_agent_versions v on v.id=c.version_id and v.workspace_id=c.workspace_id
      where c.id=${id} for no key update of c`;
    if (!call?.finish) return 'moved' as const;
    const [row] = await tx<
      RecordingRow[]
    >`select * from recordings where id=${id} and source='call' for update`;
    if (!row || (fence !== undefined && String(row.fence) !== fence)) return 'moved' as const;
    const ready = row.status === 'joined' && row.transcript !== 'pending';
    const failed = row.status === 'failed' || row.status === 'discarded';
    if (!ready && !failed) return 'moved' as const;
    const body = row.turns?.length ? transcriptBody(row.turns, id) : undefined;
    const actor: Actor = row.actor;
    const eventId =
      call.event_id ??
      (await logCustomerEvent(
        tx,
        call,
        call.definition,
        actor,
        body,
        !!row.audio_key && row.transcript !== 'ready',
      ));
    if (!eventId) {
      if (ready) await move(tx, id, 'joined', 'failed', { error: 'cannot_log' });
      return 'cannot_log' as const;
    }
    // A terminal transcription failure still leaves playable audio.
    if (ready || (failed && row.status === 'failed' && row.audio_key)) {
      const [participant] = await tx<{ record_id: string }[]>`select record_id from event_links
        where event_id=${eventId} and link='participant' and role='customer' and record_id is not null limit 1`;
      const speakers: Record<string, RecordingSpeaker> = {
        speaker_1: { name: call.definition.name },
      };
      if (participant) speakers.speaker_0 = { recordId: participant.record_id };
      await tx`update recordings set speakers=${tx.json(speakers)} where id=${id}`;
      if (body) {
        await storeEventBody(tx, workspace, {
          eventId,
          threadId: null,
          occurredAt: call.started_at ?? call.created_at,
          body,
        });
      }
      await move(tx, id, ready ? 'joined' : 'failed', 'done', {
        event_id: eventId,
        transcript: ready ? row.transcript : 'failed',
        error: null,
      });
      if (notes) await enqueueNotes(tx, id, eventId);
    }
    return 'logged' as const;
  });
}
