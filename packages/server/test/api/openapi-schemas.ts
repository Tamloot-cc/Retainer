import { writeFileSync } from 'node:fs';
import {
  automationChangeDecision,
  automationChangeInput,
  automationPrepareInput,
  automationPreviewInput,
  automationSetupDecision,
  calendarRestQuerySchema,
  createPageSchema,
  EVENT_QUERY_COLUMNS,
  jobAuthoringInput,
  jobDraftInput,
  jobDraftTriggerInput,
  jobPlanVersionInput,
  jobPrepareInput,
  jobPreviewInput,
  jobRecordFilter,
  nameSpeakersSchema,
  pageVersionSchema,
  previewPageSchema,
  publishPageSchema,
  recordingPartSchema,
  recordingSettingsSchema,
  sealRecordingSchema,
  setWhatsAppPageSchema,
  sharePageSchema,
  startRecordingSchema,
  updatePageSchema,
  updateRecordingSchema,
} from '@retainer/shared';
import { z } from 'zod';
import { createRecordInput, mergeSuggestionInput } from '../../src/api/routes/records.js';
import { commentInputSchema } from '../../src/comments/service.js';
import { createDashboardSchema, updateDashboardSchema } from '../../src/dashboards/service.js';
import { fileIntentSchema } from '../../src/files/service.js';
import { upsertRecordInput, upsertRecordsInput } from '../../src/http/record-upserts.js';
import { deleteBindingsInput } from '../../src/http/request.js';
import { addLinksInputSchema } from '../../src/memory/event-links.js';
import { logEventInputSchema } from '../../src/memory/events.js';
import { rememberInputSchema } from '../../src/memory/facts.js';
import { moveEventsInputSchema } from '../../src/memory/move.js';
import { mergeInputSchema } from '../../src/records/merge.js';
import { queryInputSchema } from '../../src/records/query.js';
import {
  bulkDeleteImpactSchema,
  patchInputSchema,
  upsertInputSchema,
} from '../../src/records/service.js';
import { searchInputSchema } from '../../src/retrieval/search.js';
import { schemaChangeRequestSchema } from '../../src/schema-engine/service.js';
import { viewAggregateSchema, viewQuerySchema } from '../../src/views/read.js';
import { createViewSchema, updateViewSchema, viewDraftSchema } from '../../src/views/service.js';
import { buildResponseSchemas } from './openapi-responses.js';

function jsonSchema(validator: z.ZodType) {
  const { $schema: _, ...schema } = z.toJSONSchema(validator, {
    io: 'input',
    override({ zodSchema, jsonSchema }) {
      if (zodSchema === jobPlanVersionInput) {
        for (const key of Object.keys(jsonSchema)) delete jsonSchema[key];
        jsonSchema.$ref = '#/components/schemas/JobPlanVersionInput';
      } else if (zodSchema === jobDraftInput.options[1].shape.triggers.unwrap().element) {
        for (const key of Object.keys(jsonSchema)) delete jsonSchema[key];
        jsonSchema.$ref = '#/components/schemas/JobProposedTrigger';
      } else if (zodSchema === jobPrepareInput.shape.input || zodSchema === jobRecordFilter) {
        jsonSchema.additionalProperties = true;
      }
    },
  });
  // JSON payloads are unrestricted values in these object maps; the override removes their recursive reference.
  if (
    [jobAuthoringInput, jobPreviewInput, automationPrepareInput, automationPreviewInput].some(
      (item) => validator === item,
    )
  )
    delete schema.$defs;
  return schema;
}

const querySort = queryInputSchema.shape.sort.unwrap();
const eventQueryInput = queryInputSchema.extend({
  filter: queryInputSchema.shape.filter.describe(
    'Filter by a shared event column or by type. The type filter supports eq, neq, and in.',
  ),
  sort: querySort
    .meta({ items: jsonSchema(querySort.element.extend({ field: z.enum(EVENT_QUERY_COLUMNS) })) })
    .optional(),
});

// These service-level rules are not expressible by converting the base Zod shapes alone.
const exclusiveTarget = { required: ['id', 'match'] };
const uniqueMatch = upsertInputSchema.shape.match
  .unwrap()
  .meta({ minProperties: 1, maxProperties: 1, description: 'Match one unique field.' })
  .optional();
const batchRecordInput = upsertRecordInput.extend({ match: uniqueMatch }).meta({
  not: {
    anyOf: [
      exclusiveTarget,
      { required: ['id', 'idempotencyKey'] },
      { required: ['match', 'idempotencyKey'] },
    ],
  },
});

export const requestValidators = {
  'accept-merge': mergeSuggestionInput,
  'activate-job-draft-trigger': jobDraftTriggerInput,
  'approve-job-draft': z.strictObject({}),
  'publish-job-draft': z.strictObject({
    allowAccess: z.string().optional(),
    pendingWork: z.enum(['drain', 'discard']).optional(),
  }),
  'decide-job-draft-access': z.strictObject({ action: z.enum(['request', 'decline']) }),
  'restore-job-plan-version': z.strictObject({ baseVersionId: z.uuid() }),
  'aggregate-records': viewAggregateSchema,
  'check-view': viewDraftSchema,
  'check-view-on-object': viewDraftSchema,
  'create-dashboard': createDashboardSchema,
  'create-comment': commentInputSchema,
  'create-file-intent': fileIntentSchema,
  'create-page': createPageSchema,
  'use-page-version': pageVersionSchema,
  'share-page': sharePageSchema,
  'preview-page': previewPageSchema,
  'publish-page': publishPageSchema,
  'update-page': updatePageSchema,
  'set-whatsapp-page': setWhatsAppPageSchema,
  'create-record': createRecordInput,
  'create-view': createViewSchema,
  'delete-event': deleteBindingsInput,
  'delete-record': deleteBindingsInput,
  'get-bulk-delete-impact': bulkDeleteImpactSchema,
  'link-event': addLinksInputSchema.meta({
    anyOf: [
      { required: ['participants'], properties: { participants: { minItems: 1 } } },
      { required: ['about'], properties: { about: { minItems: 1 } } },
    ],
  }),
  'log-event': logEventInputSchema,
  'merge-record': mergeInputSchema,
  'move-events': moveEventsInputSchema,
  'name-recording-speakers': nameSpeakersSchema,
  'recording-part': recordingPartSchema,
  'query-events': eventQueryInput,
  'prepare-automation': automationPrepareInput,
  'request-automation-change': automationChangeInput,
  'decide-automation-change': automationChangeDecision,
  'decide-automation-setup': automationSetupDecision,
  'preview-automation': automationPreviewInput,
  'prepare-job-draft': jobAuthoringInput,
  'preview-job-version': jobPreviewInput,
  'query-calendar': calendarRestQuerySchema,
  'query-records': viewQuerySchema,
  'remember-fact': rememberInputSchema,
  'request-schema-change': schemaChangeRequestSchema,
  'seal-recording': sealRecordingSchema,
  'start-recording': startRecordingSchema,
  search: searchInputSchema,
  'update-dashboard': updateDashboardSchema,
  'update-comment': commentInputSchema,
  'update-record': patchInputSchema,
  'update-recording': updateRecordingSchema,
  'update-recording-settings': recordingSettingsSchema,
  'update-view': updateViewSchema,
  'upsert-record': upsertInputSchema.extend({ match: uniqueMatch }).meta({ not: exclusiveTarget }),
  'upsert-records': upsertRecordsInput.extend({
    items: upsertRecordsInput.shape.items.meta({ items: jsonSchema(batchRecordInput) }),
  }),
} satisfies Record<string, z.ZodType>;

export const apiSchemasFile = new URL(
  '../../../../apps/docs/lib/api-schemas.json',
  import.meta.url,
);

export function buildRequestSchemas() {
  return Object.fromEntries(
    Object.entries(requestValidators).map(([operation, validator]) => [
      operation,
      jsonSchema(validator),
    ]),
  );
}

export function buildApiSchemas() {
  return { requests: buildRequestSchemas(), responses: buildResponseSchemas() };
}

if (import.meta.main) {
  writeFileSync(apiSchemasFile, `${JSON.stringify(buildApiSchemas(), null, 2)}\n`);
}
