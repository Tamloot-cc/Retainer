import type { CustomerFinish } from '@retainer/shared';
import type { Tx } from '../db/tx.js';
import { readOnlyFieldsFor } from '../extension-runtime/owned-fields.js';
import { configuredNotesField, readNotesSettings } from '../recordings/notes-settings.js';
import type { CompiledSchema } from '../schema/compiled.js';
import { readWorkspaceBindings } from '../schema/workspace-bindings.js';

export function transcriptText(transcript: CustomerFinish['transcript']) {
  return transcript.map(({ at, role, text }) => `${at} ${role}: ${text}`).join('\n');
}

/** The field the notes of a call's recording go to, kept as its event is logged. */
export async function placeCallNotes(
  tx: Tx,
  workspaceId: string,
  callId: string,
  schema: CompiledSchema,
  eventTypeId: string,
) {
  const [recording] = await tx`select id from recordings
    where id = ${callId} and source = 'call' and event_id is null for update`;
  if (!recording) return;
  const [settings, readOnly, bindings] = await Promise.all([
    readNotesSettings(tx),
    readOnlyFieldsFor(tx, { workspaceId }),
    readWorkspaceBindings(tx, workspaceId),
  ]);
  const field = configuredNotesField(schema, settings, eventTypeId, bindings, readOnly);
  await tx`update recordings set notes_field_id=${field?.id ?? null}
    where id=${callId} and source='call'`;
}
