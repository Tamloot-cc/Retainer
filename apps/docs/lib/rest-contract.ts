import type {
  Document,
  HttpMethods,
  OpenAPIV3_2,
  OperationObject,
  ParameterObject,
  ResponseObject,
} from 'fumadocs-openapi';
import apiSchemas from './api-schemas.json' with { type: 'json' };

type Schema = OpenAPIV3_2.SchemaObject | OpenAPIV3_2.ReferenceObject;
// The JSON import widens schema keywords such as "object" to string.
const requestSchemasByOperation = apiSchemas.requests as unknown as Partial<Record<string, Schema>>;

const text = { type: 'string' } as const;
const id = { type: 'string', format: 'uuid' } as const;
const timestamp = { type: 'string', format: 'date-time' } as const;
const integer = { type: 'integer' } as const;
const boolean = { type: 'boolean' } as const;
const choice = (...values: string[]) => ({ type: 'string' as const, enum: values });
const array = (items: Schema, limits: { minItems?: number; maxItems?: number } = {}): Schema => ({
  type: 'array',
  items,
  ...limits,
});
const object = (properties: Record<string, Schema>, required = Object.keys(properties)) =>
  ({
    type: 'object',
    properties,
    ...(required.length ? { required } : {}),
  }) satisfies Schema;
const map = (additionalProperties: Schema | true = true) => ({
  type: 'object' as const,
  additionalProperties,
});
const ref = (name: string): Schema => ({ $ref: `#/components/schemas/${name}` });
const bound = (minimum: number, maximum: number, defaultValue?: number): Schema => ({
  type: 'integer',
  minimum,
  maximum,
  ...(defaultValue === undefined ? {} : { default: defaultValue }),
});
const stringLength = (minLength: number, maxLength: number) =>
  ({
    type: 'string',
    minLength,
    maxLength,
  }) satisfies Schema;
const nullString: Schema = { type: ['string', 'null'] };
const paged = (name: string, item: Schema) =>
  object({ [name]: array(item), nextCursor: nullString });
const attachment = choice('participant', 'about', 'field');
const schemas: NonNullable<NonNullable<Document['components']>['schemas']> = {
  ...(apiSchemas.responses as unknown as Record<string, Schema>),
  Health: object(
    {
      status: choice('ok', 'error'),
      version: text,
      database: choice('ok', 'unreachable'),
      restrictedServingProtocol: integer,
    },
    ['status', 'version', 'database'],
  ),
  Deleted: object({ id, deleted: { type: 'boolean', const: true } }),
  CalendarEntryRead: {
    allOf: [ref('Record'), { type: 'object', required: ['calendar'] }],
  },
  LinkableRecord: { oneOf: [ref('EventRead'), ref('CalendarEntryRead')] },
};

const paths: NonNullable<Document['paths']> = {};
const hostedServer = 'https://retainer.tamloot.cc';
const localServer = 'http://localhost:8787';
const simpleId = 'd2c0648c-2994-4f16-bdf1-a0136be6037d';
const evidenceId = '0f3a026b-dd58-4cb2-a871-98a8edabec97';
const date = '2026-11-18T10:00:00Z';
const pageParams = (defaultLimit: number, max: number) => [
  query('limit', 'Maximum items in this page.', bound(1, max, defaultLimit)),
  query('cursor', 'The opaque nextCursor from the previous page.'),
];
function query(name: string, description: string, schema: Schema = text): ParameterObject {
  return { name, in: 'query', schema, description };
}
const idempotency: ParameterObject = {
  in: 'header',
  name: 'Idempotency-Key',
  schema: stringLength(1, 200),
  description: 'Reuse the same key with the same request to retry.',
};

type Access = 'public' | 'any' | 'read' | 'write' | 'schema:write' | 'admin' | 'recorder';
type Endpoint = {
  tag: string;
  method: HttpMethods;
  path: string;
  operationId: string;
  summary: string;
  access: Access;
  description?: string;
  parameters?: ParameterObject[];
  security?: OperationObject['security'];
  request?: { example?: unknown; optional?: true };
  response: { schema?: Schema; example?: unknown; status?: number; description?: string };
  additionalResponses?: Record<string, ResponseObject>;
};

const json = (schema: Schema, example?: unknown) => ({
  'application/json': { schema, ...(example !== undefined ? { example } : {}) },
});
const response = (description: string, schema?: Schema, example?: unknown): ResponseObject => ({
  description,
  ...(schema ? { content: json(schema, example) } : {}),
});

function endpoint({
  method,
  path,
  operationId,
  summary,
  tag,
  access,
  description,
  parameters = [],
  security,
  request,
  response: success,
  additionalResponses,
}: Endpoint) {
  const requestSchema = requestSchemasByOperation[operationId];
  if (request && !requestSchema) throw new Error(`Missing request schema for ${operationId}`);
  paths[path] ??= {};
  const pathParameters: ParameterObject[] = [...path.matchAll(/\{(\w+)\}/g)].map(([, name]) => ({
    in: 'path',
    name,
    required: true,
    description:
      name === 'object'
        ? 'Object API name.'
        : name === 'name'
          ? 'Template API name.'
          : 'Retainer identifier.',
    example: name === 'object' ? 'company' : name === 'name' ? 'starter' : simpleId,
    schema:
      name === 'kind'
        ? choice('job', 'plan', 'voice_agent', 'question')
        : name === 'object' ||
            name === 'name' ||
            (name === 'id' &&
              /\/(facts|context|timeline)$/.test(path) &&
              path.startsWith('/v1/records/'))
          ? text
          : id,
  }));
  const accessText =
    access === 'public'
      ? ''
      : access === 'any'
        ? 'Requires a workspace API key.'
        : access === 'recorder'
          ? 'Requires a first-party recorder bearer token.'
          : `Requires the \`${access}\` scope.`;
  const operation: OperationObject = {
    tags: [tag],
    operationId,
    summary,
    description: [description, accessText].filter(Boolean).join(' '),
    ...(access === 'public' || access === 'any' || access === 'recorder'
      ? {}
      : { 'x-retainer-scope': access }),
    ...(security !== undefined ? { security } : access === 'public' ? { security: [] } : {}),
    parameters: [...pathParameters, ...parameters],
    ...(requestSchema
      ? {
          requestBody: {
            required: !request?.optional,
            content: json(requestSchema, request?.example),
          },
        }
      : {}),
    responses: {
      [success.status ?? 200]: response(
        success.description ?? 'Successful response.',
        success.schema,
        success.example,
      ),
      ...(access === 'public' ? {} : { '401': { $ref: '#/components/responses/Unauthorized' } }),
      ...additionalResponses,
      ...(access === 'public' ? {} : { default: { $ref: '#/components/responses/ApiError' } }),
    },
  };
  paths[path][method] = operation;
}

endpoint({
  tag: 'Workspace',
  method: 'get',
  path: '/health',
  operationId: 'health',
  summary: 'Check server health',
  access: 'public',
  description: 'Check the server version and database connectivity.',
  response: { schema: ref('Health'), example: { status: 'ok', version: '0.1.0', database: 'ok' } },
  additionalResponses: {
    '503': response('The database is unreachable.', ref('Health'), {
      status: 'error',
      version: '0.1.0',
      database: 'unreachable',
    }),
  },
});
endpoint({
  tag: 'Workspace',
  method: 'get',
  path: '/v1/me',
  operationId: 'get-caller',
  summary: 'Verify the caller and workspace',
  access: 'any',
  description:
    'Read the workspace, actor, scopes, and capabilities associated with this credential.',
  response: {
    schema: ref('Session'),
    example: {
      workspace: { id: simpleId, name: 'Acme', slug: 'acme' },
      actor: { type: 'agent', id: 'inbox', name: 'Inbox agent' },
      scopes: ['read', 'write'],
      person: false,
    },
  },
});
endpoint({
  tag: 'Schema',
  method: 'get',
  path: '/v1/schema',
  operationId: 'get-schema',
  summary: 'Read the workspace schema',
  access: 'read',
  description: 'Find object and field API names, value formats, and built-in memory tools.',
  parameters: [
    query('objects', 'Only these objects, by API name and separated by commas: `person,company`.'),
  ],
  response: { schema: ref('SchemaDescription') },
});
endpoint({
  tag: 'Schema',
  method: 'get',
  path: '/v1/agent-briefing',
  operationId: 'get-agent-briefing',
  summary: 'Read what agents are told',
  access: 'read',
  description:
    'Get the MCP server instructions, the tools tools/list returns for this caller, and the guides get_guide serves.',
  response: {
    schema: object({
      instructions: text,
      tools: array(object({ name: text, description: text, inputSchema: map() })),
      guides: array(object({ name: text, description: text, markdown: text })),
    }),
  },
});

endpoint({
  tag: 'Records',
  method: 'post',
  path: '/v1/objects/{object}/records',
  operationId: 'create-record',
  summary: 'Create a record',
  access: 'write',
  parameters: [idempotency],
  request: { example: { values: { name: 'Acme' } } },
  response: { status: 201, schema: ref('WriteResult') },
});
endpoint({
  tag: 'Records',
  method: 'get',
  path: '/v1/records/{id}',
  operationId: 'get-record',
  summary: 'Read a record',
  access: 'read',
  parameters: [
    query(
      'include',
      'Comma-separated provenance, relationReferences, memberReferences, or counts.',
    ),
  ],
  response: {
    schema: ref('Record'),
    example: {
      id: simpleId,
      object: 'company',
      label: 'Acme',
      fields: { name: 'Acme' },
      createdAt: date,
      updatedAt: date,
      createdBy: { type: 'agent', id: 'inbox' },
      updatedBy: { type: 'agent', id: 'inbox' },
    },
  },
});
endpoint({
  tag: 'Records',
  method: 'patch',
  path: '/v1/records/{id}',
  operationId: 'update-record',
  summary: 'Update a record',
  access: 'write',
  description:
    'Set fields by API name. Supply expectedUpdatedAt to reject changes if the record has changed.',
  request: {
    example: { values: { name: 'Acme Ltd' }, source: evidenceId },
  },
  response: { schema: ref('WriteResult') },
});
endpoint({
  tag: 'Records',
  method: 'post',
  path: '/v1/objects/{object}/query',
  operationId: 'query-records',
  summary: 'Query records',
  access: 'read',
  description:
    'Filter, sort, and page one object by its workspace field names. The reserved object names event and events use the shared event columns and return an event page. Use POST /v1/events/query for the cross-type query schema.',
  request: { example: { filter: { name: 'Acme' }, limit: 10 } },
  response: {
    schema: { anyOf: [ref('RecordPage'), ref('EventPage')] },
    example: { records: [], nextCursor: null },
  },
});
endpoint({
  tag: 'Records',
  method: 'post',
  path: '/v1/objects/{object}/upsert',
  operationId: 'upsert-record',
  summary: 'Update or create a matching record',
  access: 'write',
  description:
    'Identify the record by ID or one unique field. Set ifMissing to create to add a record when there is no match.',
  request: {
    example: { id: simpleId, values: { name: 'Acme Ltd' }, ifMissing: 'fail' },
  },
  response: { schema: ref('WriteResult'), description: 'An existing record was found.' },
  additionalResponses: { '201': response('A record was created.', ref('WriteResult')) },
});
endpoint({
  tag: 'Records',
  method: 'post',
  path: '/v1/records/upsert',
  operationId: 'upsert-records',
  summary: 'Write multiple records',
  access: 'write',
  description: 'Process records in order. Each item returns its own result or error.',
  response: { schema: object({ results: array({ anyOf: [ref('WriteResult'), ref('Error')] }) }) },
});
endpoint({
  tag: 'Records',
  method: 'post',
  path: '/v1/objects/{object}/aggregate',
  operationId: 'aggregate-records',
  summary: 'Aggregate matching records',
  access: 'read',
  description:
    'Group by a select, a date or a single relation. Date groups use the workspace time zone and fill gaps. Use object event to count across event types.',
  request: {
    example: { aggregates: [{ field: 'amount', op: 'sum' }] },
  },
  response: { schema: ref('AggregateResult') },
});

endpoint({
  tag: 'Calendars',
  method: 'post',
  path: '/v1/calendar/query',
  operationId: 'query-calendar',
  summary: 'Query calendar availability',
  access: 'read',
  description:
    'Returns coverage and merged busy intervals in availability[].busy, including blocking records for member selectors, and readable meetings. Infer free time only where coverage is complete and no busy interval overlaps it. With schedule consent, recorder tokens can query only their own member schedule, selected with `members: ["me"]`, and can request `details: true` for meeting details and links to their own recordings.',
  security: [{ bearerAuth: [] }, { recorderBearer: [] }],
  request: { example: { from: date, to: '2026-11-25T10:00:00Z', busyOnly: true } },
  response: { schema: ref('CalendarResult') },
});
endpoint({
  tag: 'Calendars',
  method: 'get',
  path: '/v1/records/{id}/calendar',
  operationId: 'list-record-calendar',
  summary: 'List meetings attached to a record',
  access: 'read',
  parameters: [
    ...pageParams(50, 200),
    query(
      'period',
      'Upcoming entries sort earliest first. Past entries sort newest first.',
      choice('upcoming', 'past'),
    ),
  ],
  response: { schema: ref('RecordCalendarPage') },
});
endpoint({
  tag: 'Events',
  method: 'post',
  path: '/v1/events',
  operationId: 'log-event',
  summary: 'Log an event',
  access: 'write',
  description:
    'Log a conversation using an event type from your workspace. Reusing a channel and externalId returns the existing event and adds any new links.',
  request: {
    example: {
      type: 'conversation',
      channel: 'calendar',
      externalId: 'acme-renewal',
      occurredAt: date,
      title: 'Acme renewal review',
      fields: { medium: 'meeting' },
      about: [simpleId],
    },
  },
  response: { status: 201, schema: ref('LoggedEvent'), description: 'A new event was logged.' },
  additionalResponses: {
    '200': response('The event was already logged.', ref('LoggedEvent')),
    '409': response('The identity belongs to a conflicting or retracted event.', ref('Error')),
  },
});
endpoint({
  tag: 'Events',
  method: 'post',
  path: '/v1/events/query',
  operationId: 'query-events',
  summary: 'Query across event types',
  access: 'read',
  description: 'Filter by shared event columns or event type, and page the results.',
  request: { example: { filter: { type: 'conversation' }, limit: 10 } },
  response: { schema: ref('EventPage') },
});
endpoint({
  tag: 'Events',
  method: 'get',
  path: '/v1/events/{id}',
  operationId: 'get-event',
  summary: 'Read an event',
  access: 'read',
  response: { schema: ref('EventRead') },
});
endpoint({
  tag: 'Events',
  method: 'post',
  path: '/v1/events/{id}/links',
  operationId: 'link-event',
  summary: 'Link an event or calendar entry to records',
  access: 'write',
  description:
    'Add participants or records the event or calendar entry is about. Existing links are preserved.',
  request: {
    example: { about: [simpleId] },
  },
  response: { schema: { allOf: [ref('LinkableRecord'), object({ added: ref('AddedLinks') })] } },
});
endpoint({
  tag: 'Facts',
  method: 'post',
  path: '/v1/records/{id}/facts',
  operationId: 'remember-fact',
  summary: 'Remember a fact',
  access: 'write',
  description:
    'Cite the event a fact came from when it is available. The ID can also be workspace or me for a memory profile.',
  parameters: [idempotency],
  request: {
    example: { text: 'Acme needs legal review before renewal.', source: evidenceId },
  },
  response: { status: 201, schema: object({ fact: ref('Fact') }) },
});
endpoint({
  tag: 'Facts',
  method: 'get',
  path: '/v1/records/{id}/facts',
  operationId: 'list-facts',
  summary: 'List facts',
  access: 'read',
  description: 'List facts about a record, the workspace profile, or the personal profile.',
  parameters: pageParams(100, 500),
  response: { schema: ref('FactsPage') },
});
endpoint({
  tag: 'Facts',
  method: 'delete',
  path: '/v1/facts/{id}',
  operationId: 'retract-fact',
  summary: 'Retract a fact',
  access: 'read',
  description:
    'Shared facts also require write. A signed-in person may retract their own personal fact.',
  response: { schema: ref('Deleted') },
});
endpoint({
  tag: 'Retrieval',
  method: 'post',
  path: '/v1/search',
  operationId: 'search',
  summary: 'Search records, facts, and events',
  access: 'read',
  description: 'Search workspace text. The limit applies separately to each result category.',
  request: {
    example: { query: 'Acme renewal', limit: 10 },
  },
  response: { schema: ref('SearchResult') },
});

const schemaStatus = choice('applied', 'proposed', 'rejected', 'failed');
const schemaChange = ref('SchemaChange');
const schemaResult = ref('SchemaChangeResult');
endpoint({
  tag: 'Schema',
  method: 'post',
  path: '/v1/schema/changes',
  operationId: 'request-schema-change',
  summary: 'Request a schema change',
  access: 'schema:write',
  description:
    'Submit schema operations and optional workspace bindings. Initial business schema requires both bindings. A binding-only change sends an empty operations array. Changes that need review are proposed for a workspace administrator.',
  response: {
    schema: schemaResult,
    description: 'The schema change was applied or made no changes.',
  },
  additionalResponses: {
    '202': response('The proposal is pending review.', schemaResult),
    '409': response('The change failed to apply.', schemaResult),
  },
});
endpoint({
  tag: 'Schema',
  method: 'get',
  path: '/v1/schema/changes',
  operationId: 'list-schema-changes',
  summary: 'List schema changes',
  access: 'read',
  parameters: [...pageParams(50, 200), query('status', 'Filter by change status.', schemaStatus)],
  response: {
    schema: object({ changes: array(schemaChange), total: integer, nextCursor: nullString }),
  },
});
endpoint({
  tag: 'Schema',
  method: 'get',
  path: '/v1/schema/changes/{id}',
  operationId: 'get-schema-change',
  summary: 'Read a schema change',
  access: 'read',
  response: { schema: schemaChange },
});
for (const decision of ['approve', 'reject'] as const) {
  endpoint({
    tag: 'Schema',
    method: 'post',
    path: `/v1/schema/changes/{id}/${decision}`,
    operationId: `${decision}-schema-change`,
    summary: decision === 'approve' ? 'Approve a schema change' : 'Reject a schema change',
    access: 'admin',
    description: 'The caller must act as a user.',
    response: { schema: schemaResult },
    additionalResponses: { '409': response('The change failed to apply.', schemaResult) },
  });
}
endpoint({
  tag: 'Schema',
  method: 'get',
  path: '/v1/templates',
  operationId: 'list-templates',
  summary: 'List workspace templates',
  access: 'read',
  response: { schema: object({ templates: array(ref('TemplateView')) }) },
});
endpoint({
  tag: 'Schema',
  method: 'post',
  path: '/v1/templates/{name}/apply',
  operationId: 'apply-template',
  summary: 'Apply a workspace template',
  access: 'schema:write',
  response: { schema: schemaResult },
});

endpoint({
  tag: 'Records',
  method: 'get',
  path: '/v1/records/{id}/delete-impact',
  operationId: 'get-delete-impact',
  summary: 'Preview the impact of a record deletion',
  access: 'read',
  response: { schema: ref('DeleteImpact') },
});
endpoint({
  tag: 'Records',
  method: 'post',
  path: '/v1/records/delete-impact',
  operationId: 'get-bulk-delete-impact',
  summary: 'Preview the impact of several record deletions',
  access: 'read',
  response: { schema: ref('BulkDeleteImpact') },
});
endpoint({
  tag: 'Records',
  method: 'delete',
  path: '/v1/records/{id}',
  operationId: 'delete-record',
  summary: 'Soft-delete a record',
  access: 'write',
  description: 'For events, also retracts facts and field claims that depended on the event.',
  request: { optional: true },
  response: { schema: ref('DeleteRecord') },
});
endpoint({
  tag: 'Records',
  method: 'post',
  path: '/v1/records/{id}/merge',
  operationId: 'merge-record',
  summary: 'Merge two records',
  access: 'write',
  description: 'The caller must act as a user. The ID in the URL identifies the survivor.',
  parameters: [idempotency],
  response: { schema: ref('MergeResult') },
});
endpoint({
  tag: 'Records',
  method: 'get',
  path: '/v1/records/{id}/linked',
  operationId: 'list-linked-records',
  summary: 'List records linked to a record',
  access: 'read',
  parameters: [
    ...pageParams(50, 200),
    query('object', 'Filter by the linked record object API name.'),
  ],
  response: { schema: ref('LinkedRecordPage') },
});

endpoint({
  tag: 'Retrieval',
  method: 'get',
  path: '/v1/records/{id}/activity',
  operationId: 'list-record-activity',
  summary: 'Read the record page activity feed',
  description:
    'Newest first. Includes team comments and visible Job outcomes for display. Comments and Job reports cannot be cited as evidence. Calls include a Job link when the reader can open that Job.',
  access: 'read',
  parameters: [
    ...pageParams(50, 200),
    query(
      'types',
      'Comma-separated kinds. Choose any of event, entry, job, field_change and comment. Jobs include their linked calls.',
    ),
    query(
      'channel',
      'Only communications from this source. The first page lists available sources.',
    ),
    query('fields', 'Comma-separated field API names to include for record changes.'),
    query('q', 'Find text within activity, up to 200 characters.'),
  ],
  response: { schema: ref('RecordActivityPage') },
});
endpoint({
  tag: 'Events',
  method: 'get',
  path: '/v1/records/{id}/events',
  operationId: 'list-record-events',
  summary: 'List events linked to a record',
  access: 'read',
  parameters: [
    ...pageParams(50, 200),
    query('link', 'Filter by how the event is attached.', attachment),
    query('channel', 'Only events from this source.'),
    query('include', 'Use channels on the first unfiltered page to list all available sources.'),
  ],
  response: { schema: ref('AttachedEventPage') },
});
endpoint({
  tag: 'Events',
  method: 'post',
  path: '/v1/events/move',
  operationId: 'move-events',
  summary: 'Move events to a different type',
  access: 'schema:write',
  description:
    'Use dryRun to preview the change. Applying a move requires a user with admin scope.',
  request: {
    example: { from: 'meeting', to: 'conversation', defaults: { medium: 'meeting' }, dryRun: true },
  },
  response: { schema: ref('MoveEventsResult') },
});
endpoint({
  tag: 'Events',
  method: 'delete',
  path: '/v1/events/{id}',
  operationId: 'delete-event',
  summary: 'Delete an event and retract its claims',
  access: 'write',
  request: { optional: true },
  response: { schema: ref('RetractEvent') },
});
for (const { suffix, operationId, summary } of [
  {
    suffix: 'participants/{participantId}',
    operationId: 'remove-event-participant',
    summary: 'Remove an event participant',
  },
  {
    suffix: 'about/{recordId}',
    operationId: 'remove-event-about',
    summary: 'Unlink a record from an event',
  },
]) {
  endpoint({
    tag: 'Events',
    method: 'delete',
    path: `/v1/events/{id}/${suffix}`,
    operationId,
    summary,
    access: 'write',
    description:
      'The caller must act as a user. Managed calendar participants are set by the provider.',
    response: { schema: ref('LinkableRecord') },
  });
}
endpoint({
  tag: 'Events',
  method: 'get',
  path: '/v1/events/{id}/content',
  operationId: 'get-event-content',
  summary: 'Read full event content',
  access: 'read',
  parameters: [query('after', 'The opaque nextAfter from the previous page.')],
  response: { schema: ref('EventContentPage') },
});
endpoint({
  tag: 'Events',
  method: 'get',
  path: '/v1/events/{id}/claims',
  operationId: 'get-event-claims',
  summary: 'Read assertions and facts that cite an event',
  access: 'read',
  parameters: [
    query('limit', 'Maximum items per collection.', bound(1, 200, 50)),
    query('assertionsCursor', 'Assertions page cursor.'),
    query('factsCursor', 'Facts page cursor.'),
    query('own', 'Set false to omit assertions on the event itself.', boolean),
  ],
  response: {
    schema: object({
      assertions: array(ref('Assertion')),
      facts: array(ref('HistoricalFact')),
      nextCursors: object({ assertions: nullString, facts: nullString }),
    }),
  },
});

endpoint({
  tag: 'Members',
  method: 'get',
  path: '/v1/members',
  operationId: 'list-members',
  summary: 'List workspace members',
  access: 'read',
  description:
    'List who a member field can hold, by name. Extension credentials get no email, image, or role.',
  parameters: [
    query('search', 'Part of a name or email.'),
    query(
      'former',
      'Pass true to list people who left and still hold records, instead of current members.',
      boolean,
    ),
    query('object', 'With former, an object API name: only people who hold its records.'),
    ...pageParams(50, 100),
  ],
  response: { schema: ref('MemberPage') },
});
endpoint({
  tag: 'Members',
  method: 'get',
  path: '/v1/members/{id}/assignments',
  operationId: 'list-member-assignments',
  summary: "Count a member's assigned records",
  access: 'read',
  description: 'Count the live records each member field assigns to a current or former member.',
  response: { schema: ref('MemberAssignments') },
});
endpoint({
  tag: 'Members',
  method: 'get',
  path: '/v1/assigned',
  operationId: 'list-assigned',
  summary: 'List records newly assigned to you',
  access: 'read',
  description:
    'List records someone else assigned in the last 14 days to the person this credential works for, newest first, until that person changes the record. A credential that works for no person gets 422 no_person. For everything assigned to someone, filter a member field instead.',
  response: { schema: ref('AssignedList') },
});
endpoint({
  tag: 'Retrieval',
  method: 'get',
  path: '/v1/records/{id}/context',
  operationId: 'get-context',
  summary: 'Read a context pack',
  access: 'read',
  description:
    'Get selected fields, facts, and related information for a record or supported memory alias.',
  parameters: [
    query('tokenBudget', 'Approximate size budget for the context pack.', bound(1, 16000, 2000)),
  ],
  response: { schema: { anyOf: [ref('ContextPack'), ref('ProfileContextPack')] } },
});
endpoint({
  tag: 'Retrieval',
  method: 'get',
  path: '/v1/records/{id}/timeline',
  operationId: 'get-timeline',
  summary: 'Read a record timeline',
  access: 'read',
  parameters: [
    ...pageParams(50, 200),
    query('types', 'Comma-separated timeline item types.'),
    query('fields', 'Comma-separated field API names.'),
    query('eventTypes', 'Comma-separated event type API names.'),
    query('from', 'Start of the time range.', timestamp),
    query('to', 'End of the time range.', timestamp),
  ],
  response: { schema: ref('TimelinePage') },
});

endpoint({
  tag: 'Dashboards',
  method: 'get',
  path: '/v1/dashboards',
  operationId: 'list-dashboards',
  summary: 'List visible dashboards',
  access: 'read',
  parameters: [query('chatId', 'Limit to dashboards saved from an open chat you own.', id)],
  response: { schema: object({ dashboards: array(ref('DashboardSummary')) }) },
});
endpoint({
  tag: 'Dashboards',
  method: 'post',
  path: '/v1/dashboards',
  operationId: 'create-dashboard',
  summary: 'Pin a dashboard',
  access: 'write',
  description:
    'Save a read-only OpenUI Lang program. Its queries run with the viewer’s credential when opened.',
  request: { example: { name: 'Pipeline', program: 'root = Dashboard("Pipeline", [])' } },
  response: { status: 201, schema: ref('SavedDashboard') },
  additionalResponses: { '422': response('Invalid dashboard program or chat.', ref('Error')) },
});
endpoint({
  tag: 'Dashboards',
  method: 'get',
  path: '/v1/dashboards/{id}',
  operationId: 'get-dashboard',
  summary: 'Read a saved dashboard',
  access: 'read',
  response: { schema: ref('SavedDashboard') },
});
endpoint({
  tag: 'Dashboards',
  method: 'patch',
  path: '/v1/dashboards/{id}',
  operationId: 'update-dashboard',
  summary: 'Update a saved dashboard',
  access: 'write',
  description: 'Send the last updatedAt as expectedUpdatedAt. The creator can change visibility.',
  request: { example: { name: 'Open pipeline', expectedUpdatedAt: date } },
  response: { schema: ref('SavedDashboard') },
  additionalResponses: {
    '409': response('Dashboard changed since it was read.', ref('Error')),
    '422': response('Invalid dashboard program or chat.', ref('Error')),
  },
});
endpoint({
  tag: 'Dashboards',
  method: 'delete',
  path: '/v1/dashboards/{id}',
  operationId: 'delete-dashboard',
  summary: 'Delete a saved dashboard',
  access: 'write',
  description: 'The result has undo.id, which brings it back with its old ID for 30 days.',
  response: { schema: ref('SavedItemDeleted') },
});

endpoint({
  tag: 'Pages',
  method: 'get',
  path: '/v1/pages',
  operationId: 'list-pages',
  summary: 'List pages',
  access: 'read',
  parameters: [
    ...pageParams(50, 100),
    query('deleted', 'Only pages that can still be restored.', boolean),
    query('record', 'Only pages that fit this record, each with its open link for it.', id),
  ],
  response: { schema: object({ items: array(ref('PageSummary')), nextCursor: nullString }) },
});
endpoint({
  tag: 'Pages',
  method: 'post',
  path: '/v1/pages',
  operationId: 'create-page',
  summary: 'Create a page',
  access: 'write',
  description:
    'Saves a draft and returns a preview of it, filled with a record when it has an object. Add publish to make it live at once. Read the warnings for what will not work once served.',
  parameters: [idempotency],
  request: {
    example: {
      title: 'Survey',
      html: '<!doctype html><title>Survey</title>',
      object: 'person',
      fields: ['name'],
    },
  },
  response: { status: 201, schema: ref('SavedPage') },
});
endpoint({
  tag: 'Pages',
  method: 'get',
  path: '/v1/pages/{id}',
  operationId: 'get-page',
  summary: 'Read a page',
  access: 'read',
  parameters: [
    query('include', 'Add the HTML, title and fields.', choice('source')),
    query('version', 'With include=source, a published version instead of the draft.', integer),
    query('offset', 'With include=source, where the part of the HTML starts.', {
      type: 'integer',
      minimum: 0,
    }),
    query('length', 'With include=source, how many characters to return.', integer),
  ],
  response: { schema: ref('PageDetail') },
});
endpoint({
  tag: 'Pages',
  method: 'patch',
  path: '/v1/pages/{id}',
  operationId: 'update-page',
  summary: 'Edit a page',
  access: 'write',
  description:
    'Changes the draft, unless publish is set. Send the revision you read, and either the whole html or edits to it.',
  request: { example: { revision: 1, edits: [{ oldText: 'Survey', newText: 'New survey' }] } },
  response: { schema: ref('SavedPage') },
  additionalResponses: {
    '409': response('The page changed since it was read (page_changed).', ref('Error')),
  },
});
endpoint({
  tag: 'Pages',
  method: 'post',
  path: '/v1/pages/{id}/preview',
  operationId: 'preview-page',
  summary: 'Preview a page',
  access: 'read',
  description:
    'Returns a URL that opens without signing in for 15 minutes. Its form saves nothing. Without record, it shows one that fits.',
  request: { example: {} },
  response: { status: 201, schema: ref('PagePreview') },
  additionalResponses: {
    '422': response(
      'Pages has no address of its own (pages_not_configured), or the record does not fit.',
      ref('Error'),
    ),
  },
});
endpoint({
  tag: 'Pages',
  method: 'post',
  path: '/v1/pages/{id}/publish',
  operationId: 'publish-page',
  summary: 'Publish a page',
  access: 'write',
  description:
    'Shows the draft on every link, and reopens the links of an unpublished page. Sends nothing.',
  request: { example: { revision: 1 } },
  response: { schema: ref('PublishedPage') },
  additionalResponses: {
    '409': response('The page changed since it was reviewed (page_changed).', ref('Error')),
    '422': response(
      'Pages has no address of its own (pages_not_configured), or the record does not fit.',
      ref('Error'),
    ),
  },
});
endpoint({
  tag: 'Pages',
  method: 'post',
  path: '/v1/pages/{id}/use-version',
  operationId: 'use-page-version',
  summary: 'Go back to a version',
  access: 'write',
  description: 'Shows an earlier version on every link. The draft stays as it is.',
  request: { example: { version: 1 } },
  response: { schema: ref('PublishedPage') },
});
endpoint({
  tag: 'Pages',
  method: 'post',
  path: '/v1/pages/{id}/share',
  operationId: 'share-page',
  summary: 'Share a page',
  access: 'write',
  description:
    'Returns the address to send. It stays the same for this page and record, and shows the record as it is when opened. A page that was never published is published first.',
  request: { example: {} },
  response: { schema: ref('SharedPage') },
  additionalResponses: {
    '409': response('The page is unpublished (page_not_published).', ref('Error')),
    '422': response(
      'Pages has no address of its own (pages_not_configured), or the record is missing or does not fit.',
      ref('Error'),
    ),
  },
});
endpoint({
  tag: 'Pages',
  method: 'post',
  path: '/v1/pages/{id}/unpublish',
  operationId: 'unpublish-page',
  summary: 'Unpublish a page',
  access: 'write',
  description: 'Pauses every link. Publishing again reopens them.',
  response: { schema: ref('PageDetail') },
});
endpoint({
  tag: 'Pages',
  method: 'delete',
  path: '/v1/pages/{id}',
  operationId: 'delete-page',
  summary: 'Delete a page',
  access: 'write',
  description: 'Hides the page, its links and its answers. It can be restored for 30 days.',
  response: { schema: ref('DeletedPage') },
});
endpoint({
  tag: 'Pages',
  method: 'post',
  path: '/v1/pages/{id}/restore',
  operationId: 'restore-page',
  summary: 'Restore a page',
  access: 'write',
  description: 'The page comes back unpublished.',
  response: { schema: ref('PageDetail') },
  additionalResponses: {
    '410': response('More than 30 days have passed (restore_expired).', ref('Error')),
  },
});
endpoint({
  tag: 'Pages',
  method: 'get',
  path: '/v1/pages/{id}/links',
  operationId: 'list-page-links',
  summary: 'List a page’s links',
  access: 'read',
  description: 'Never returns addresses.',
  parameters: [...pageParams(50, 100)],
  response: { schema: object({ items: array(ref('PageLink')), nextCursor: nullString }) },
});
endpoint({
  tag: 'Pages',
  method: 'post',
  path: '/v1/page-links/{id}/stop',
  operationId: 'stop-page-link',
  summary: 'Stop a page link',
  access: 'write',
  description: 'Closes the address for good. Sharing again makes a new one.',
  response: { schema: ref('PageLink') },
});
endpoint({
  tag: 'Pages',
  method: 'get',
  path: '/v1/page-submissions',
  operationId: 'list-page-submissions',
  summary: 'List page answers',
  access: 'read',
  description: 'Newest first. Each has its first few answers, which are untrusted text.',
  parameters: [
    ...pageParams(50, 100),
    query('page', 'Answers to this page.', id),
    query('version', 'With page, answers to this version.', integer),
    query('link', 'Answers through this link.', id),
    query('record', 'Answers through this record’s links.', id),
    query('deleted', 'Only answers that can still be restored.', boolean),
  ],
  response: { schema: object({ items: array(ref('PageSubmission')), nextCursor: nullString }) },
});
endpoint({
  tag: 'Pages',
  method: 'get',
  path: '/v1/page-submissions/{id}',
  operationId: 'get-page-submission',
  summary: 'Read page answers',
  access: 'read',
  response: { schema: ref('PageSubmissionDetail') },
});
endpoint({
  tag: 'Pages',
  method: 'delete',
  path: '/v1/page-submissions/{id}',
  operationId: 'delete-page-submission',
  summary: 'Delete page answers',
  access: 'write',
  description: 'They can be restored for 30 days.',
  response: { schema: ref('DeletedPageSubmission') },
});
endpoint({
  tag: 'Pages',
  method: 'post',
  path: '/v1/page-submissions/{id}/restore',
  operationId: 'restore-page-submission',
  summary: 'Restore page answers',
  access: 'write',
  response: { schema: ref('PageSubmissionDetail') },
  additionalResponses: {
    '410': response('More than 30 days have passed (restore_expired).', ref('Error')),
  },
});

const pageOff = response('The WhatsApp page is off (whatsapp_page_off).', ref('Error'));
endpoint({
  tag: 'WhatsApp',
  method: 'get',
  path: '/v1/whatsapp-chats',
  operationId: 'list-whatsapp-chats',
  summary: 'List WhatsApp chats',
  access: 'read',
  description: 'Newest first. What people wrote is untrusted text. Nothing here sends a message.',
  parameters: [
    ...pageParams(50, 100),
    query('search', 'Part of a name, or of a phone number in any form.'),
    query('object', 'Only chats with a record of this object, such as patient.'),
    query('unmatched', 'Only chats with nobody in Retainer.', boolean),
    query('record', 'Only the chats of this record.', id),
    query('number', 'Only chats on this number of the workspace.'),
  ],
  response: { schema: object({ chats: array(ref('WhatsAppChat')), nextCursor: nullString }) },
  additionalResponses: { '409': pageOff },
});
endpoint({
  tag: 'WhatsApp',
  method: 'get',
  path: '/v1/whatsapp-chats/{id}',
  operationId: 'get-whatsapp-chat',
  summary: 'Read a WhatsApp chat',
  access: 'read',
  description: 'The chat and its messages, newest first.',
  parameters: pageParams(50, 100),
  response: {
    schema: object({
      chat: ref('WhatsAppChat'),
      messages: array(ref('WhatsAppChatMessage')),
      nextCursor: nullString,
    }),
  },
  additionalResponses: { '409': pageOff },
});
endpoint({
  tag: 'WhatsApp',
  method: 'get',
  path: '/v1/whatsapp-chats/page',
  operationId: 'get-whatsapp-page',
  summary: 'Check the WhatsApp page',
  access: 'read',
  description: 'Whether members can read the chats, and on which numbers.',
  response: { schema: ref('WhatsAppPageState') },
});
endpoint({
  tag: 'WhatsApp',
  method: 'put',
  path: '/v1/whatsapp-chats/page',
  operationId: 'set-whatsapp-page',
  summary: 'Turn the WhatsApp page on or off',
  access: 'write',
  description:
    'Only an Admin, or an agent they trust. On lets everyone in the workspace read the chats. Off hides them, and messages are still saved.',
  request: { example: { on: true } },
  response: { schema: ref('WhatsAppPageState') },
  additionalResponses: {
    '409': response('The workspace has no WhatsApp number (no_whatsapp_number).', ref('Error')),
  },
});

endpoint({
  tag: 'Views',
  method: 'post',
  path: '/v1/undo/{id}',
  operationId: 'undo-change',
  summary: 'Undo a change',
  access: 'write',
  description:
    'Takes undo.id from a change to a view, dashboard or automation. A deleted view or dashboard returns with its old ID, and an edit goes back to the version before it, for 30 days. Completed effects of an automation remain. An identical retry is safe.',
  response: { schema: ref('Undone') },
  additionalResponses: {
    '404': response('Nothing to undo: too old, or changed again since.', ref('Error')),
    '409': response('The item changed since.', ref('Error')),
  },
});

endpoint({
  tag: 'Views',
  method: 'get',
  path: '/v1/objects/{object}/views',
  operationId: 'list-views',
  summary: 'List saved views',
  access: 'read',
  response: { schema: object({ views: array(ref('SavedView')) }) },
});
endpoint({
  tag: 'Views',
  method: 'post',
  path: '/v1/objects/{object}/views',
  operationId: 'create-view',
  summary: 'Create a saved view',
  access: 'write',
  request: {
    example: { name: 'Pipeline', kind: 'table', visibility: 'workspace' },
  },
  response: { status: 201, schema: ref('SavedView') },
});
for (const [path, operationId] of [
  ['/v1/views/check', 'check-view'],
  ['/v1/objects/{object}/views/check', 'check-view-on-object'],
] as const) {
  endpoint({
    tag: 'Views',
    method: 'post',
    path,
    operationId,
    summary: 'Check a view draft',
    access: 'read',
    description: 'Validate a draft and count matching records with the caller’s access.',
    request: { example: { object: 'deal', name: 'Pipeline', kind: 'table', groupBy: 'company' } },
    response: { schema: ref('ViewCheckResult') },
  });
}

endpoint({
  tag: 'Views',
  method: 'get',
  path: '/v1/views/{id}',
  operationId: 'get-view',
  summary: 'Read a saved view',
  access: 'read',
  response: { schema: ref('SavedView') },
});
endpoint({
  tag: 'Views',
  method: 'patch',
  path: '/v1/views/{id}',
  operationId: 'update-view',
  summary: 'Update a saved view',
  access: 'write',
  description:
    'Only fields included in the request are changed. A stale expectedUpdatedAt returns 409.',
  request: { example: { name: 'Open deals' } },
  response: { schema: ref('SavedView') },
});
endpoint({
  tag: 'Views',
  method: 'delete',
  path: '/v1/views/{id}',
  operationId: 'delete-view',
  summary: 'Delete a saved view',
  access: 'write',
  response: { schema: ref('Deleted') },
});

endpoint({
  tag: 'Comments',
  method: 'get',
  path: '/v1/records/{id}/comments',
  operationId: 'list-comments',
  summary: 'List comments',
  access: 'read',
  parameters: pageParams(50, 200),
  response: { schema: ref('CommentPage') },
});
const commentBody = {
  example: { body: 'Loop in legal before renewal.' },
};
endpoint({
  tag: 'Comments',
  method: 'post',
  path: '/v1/records/{id}/comments',
  operationId: 'create-comment',
  summary: 'Add a comment',
  access: 'write',
  description: 'The caller must act as a user.',
  parameters: [idempotency],
  request: commentBody,
  response: { status: 201, schema: ref('Comment') },
});
endpoint({
  tag: 'Comments',
  method: 'patch',
  path: '/v1/comments/{id}',
  operationId: 'update-comment',
  summary: 'Edit a comment',
  access: 'write',
  description: 'Only the original author can edit a comment.',
  parameters: [idempotency],
  request: commentBody,
  response: { schema: ref('Comment') },
});
endpoint({
  tag: 'Comments',
  method: 'delete',
  path: '/v1/comments/{id}',
  operationId: 'delete-comment',
  summary: 'Delete a comment',
  access: 'write',
  description: 'The author or a user with admin scope can delete it.',
  parameters: [idempotency],
  response: { schema: ref('Deleted') },
});

const collections = [
  'pendingAssertions',
  'unresolvedParticipants',
  'mergeSuggestions',
  'deletionRequests',
  'jobQuestions',
];
endpoint({
  tag: 'Review',
  method: 'get',
  path: '/v1/review',
  operationId: 'get-review-queue',
  summary: 'Read the review queue',
  access: 'read',
  parameters: [
    query('limit', 'Maximum items per collection.', bound(1, 500, 100)),
    ...collections.map((name) => query(`${name}Cursor`, `Page cursor for ${name}.`)),
  ],
  response: { schema: ref('ReviewQueue') },
});
endpoint({
  tag: 'Review',
  method: 'get',
  path: '/v1/records/{id}/assertions',
  operationId: 'list-assertions',
  summary: 'List field assertions for a record',
  access: 'read',
  parameters: [...pageParams(50, 200), query('field', 'Filter by field API name.')],
  response: { schema: paged('items', ref('Assertion')) },
});
endpoint({
  tag: 'Review',
  method: 'get',
  path: '/v1/assertions/{id}',
  operationId: 'get-assertion',
  summary: 'Read an assertion',
  access: 'read',
  response: { schema: ref('Assertion') },
});
for (const decision of ['accept', 'reject'] as const) {
  endpoint({
    tag: 'Review',
    method: 'post',
    path: `/v1/assertions/{id}/${decision}`,
    operationId: `${decision}-assertion`,
    summary:
      decision === 'accept' ? 'Accept a proposed field value' : 'Reject a proposed field value',
    access: 'write',
    description: 'The caller must act as a user.',
    response: {
      schema: object(
        {
          assertionId: id,
          status: choice('accepted', 'rejected'),
          fields: map(choice('applied', 'pending_review', 'superseded')),
          record: ref('Record'),
        },
        ['assertionId', 'status', 'record'],
      ),
    },
  });
}
endpoint({
  tag: 'Review',
  method: 'post',
  path: '/v1/review/merges/{id}/merge',
  operationId: 'accept-merge',
  summary: 'Accept a merge suggestion',
  access: 'write',
  description: 'The caller must act as a user. Set keep to the record ID that should survive.',
  request: { example: { keep: simpleId } },
  response: { schema: ref('MergeResult') },
});
endpoint({
  tag: 'Review',
  method: 'post',
  path: '/v1/review/merges/{id}/dismiss',
  operationId: 'dismiss-merge',
  summary: 'Dismiss a merge suggestion',
  access: 'write',
  description: 'The caller must act as a user.',
  response: { schema: ref('MergeSuggestionDecision') },
});

endpoint({
  tag: 'Files',
  method: 'post',
  path: '/v1/files/intents',
  operationId: 'create-file-intent',
  summary: 'Create a file upload intent',
  access: 'write',
  description:
    'Upload the bytes to the signed transfer URL, then finalize the file before referencing it.',
  parameters: [{ ...idempotency, required: true }],
  response: { status: 201, schema: object({ id, upload: ref('FileTransfer') }) },
});
endpoint({
  tag: 'Files',
  method: 'post',
  path: '/v1/files/{id}/finalize',
  operationId: 'finalize-file',
  summary: 'Finalize a file upload',
  access: 'write',
  response: { schema: { allOf: [ref('FileMetadata'), object({ id, state: choice('ready') })] } },
});
endpoint({
  tag: 'Files',
  method: 'get',
  path: '/v1/files/{id}',
  operationId: 'get-file',
  summary: 'Read file metadata',
  access: 'read',
  response: { schema: { allOf: [ref('FileMetadata'), object({ id })] } },
});
endpoint({
  tag: 'Files',
  method: 'post',
  path: '/v1/files/{id}/download',
  operationId: 'download-file',
  summary: 'Request a signed download',
  access: 'read',
  response: { schema: ref('FileTransfer') },
});
const recordingId = '0198a2c4-7b3e-7c55-9d1a-2f6e8b4c1a07';
const recordingNote =
  'The owner and workspace admins see a recording before its event exists; afterwards, whoever can see the event.';
endpoint({
  tag: 'Recordings',
  method: 'get',
  path: '/v1/recorder/me',
  operationId: 'get-recorder-identity',
  summary: 'Read the member and workspace for a recorder login',
  access: 'recorder',
  security: [{ recorderBearer: [] }],
  response: { schema: ref('RecorderIdentity') },
});
endpoint({
  tag: 'Recordings',
  method: 'get',
  path: '/v1/recorder/people',
  operationId: 'search-recorder-people',
  summary: 'Find people to add to a meeting',
  description:
    'Finds people by name (the record label) or by the start of an email. It searches the person type the recording settings map, or any record with a unique email when none is mapped. Returns at most 10, each with its ID, name and one email.',
  access: 'recorder',
  security: [{ recorderBearer: [] }],
  parameters: [
    {
      ...query('q', 'A name or the start of an email address.', stringLength(1, 200)),
      required: true,
    },
  ],
  response: { schema: ref('RecorderPeople') },
});
endpoint({
  tag: 'Recordings',
  method: 'delete',
  path: '/v1/recorder/session',
  operationId: 'revoke-recorder-session',
  summary: 'Revoke the current recorder login',
  access: 'recorder',
  security: [{ recorderBearer: [] }],
  response: { status: 204 },
});
endpoint({
  tag: 'Recordings',
  method: 'get',
  path: '/v1/recordings/config',
  operationId: 'get-recording-config',
  summary: 'Read what this server supports for recordings',
  access: 'read',
  description:
    'Limits, accepted formats and whether recordings are transcribed. Ask before offering to record.',
  response: { schema: ref('RecordingConfig') },
});
endpoint({
  tag: 'Recordings',
  method: 'get',
  path: '/v1/recordings/settings',
  operationId: 'get-recording-settings',
  summary: "Read the workspace's recording settings",
  access: 'read',
  response: { schema: ref('RecordingSettings') },
});
endpoint({
  tag: 'Recordings',
  method: 'put',
  path: '/v1/recordings/settings',
  operationId: 'update-recording-settings',
  summary: 'Turn recording on or off',
  access: 'admin',
  description:
    'Sets whether members may record, audio retention, AI notes, guest creation, and optional notes overrides for custom voice-agent event types. The workspace schema supplies the default destinations.',
  request: { example: { enabled: true, keepAudioDays: 90 } },
  response: { schema: ref('RecordingSettings') },
});
endpoint({
  tag: 'Recordings',
  method: 'post',
  path: '/v1/recordings/settings/notes-plan',
  operationId: 'preview-recording-notes-plan',
  summary: 'Read AI notes destinations and override options',
  access: 'admin',
  response: { schema: ref('RecordingNotesPlan') },
});
endpoint({
  tag: 'Recordings',
  method: 'get',
  path: '/v1/recordings/{id}/notes',
  operationId: 'get-recording-notes',
  summary: 'Read AI notes for a visible recording',
  access: 'read',
  response: { schema: ref('RecordingNotes') },
});
endpoint({
  tag: 'Recordings',
  method: 'post',
  path: '/v1/recordings',
  operationId: 'start-recording',
  summary: 'Start a recording',
  access: 'write',
  description:
    'Starting again with the same clientRecordingId returns the same recording (200). alsoRecording lists other recordings of the same meeting.',
  request: {
    example: {
      clientRecordingId: 'web-2026-12-02-0001',
      source: 'web',
      mediaType: 'audio/webm',
      startedAt: '2026-12-02T10:00:00Z',
      title: 'Pilot review',
    },
  },
  response: { status: 201, schema: ref('StartRecordingResult') },
});
endpoint({
  tag: 'Recordings',
  method: 'get',
  path: '/v1/recordings',
  operationId: 'list-recordings',
  summary: 'List recordings',
  access: 'read',
  description:
    'Your own recordings, newest first; an admin may pass all=true for everyone’s. outstanding=true keeps only those still under way or failed.',
  parameters: [
    { in: 'query', name: 'all', schema: boolean },
    // A recording's ID (UUIDv7, so newest first): the last page's nextBefore.
    { in: 'query', name: 'before', schema: id },
    { in: 'query', name: 'limit', schema: bound(1, 200, 50) },
    // Only recordings still under way or failed: sealed, joined, failed, or done with text pending.
    { in: 'query', name: 'outstanding', schema: boolean },
  ],
  response: { schema: ref('RecordingPage') },
});
endpoint({
  tag: 'Recordings',
  method: 'get',
  path: '/v1/recordings/{id}',
  operationId: 'get-recording',
  summary: 'Read a recording',
  access: 'read',
  description: recordingNote,
  response: { schema: ref('Recording') },
});
endpoint({
  tag: 'Recordings',
  method: 'patch',
  path: '/v1/recordings/{id}',
  operationId: 'update-recording',
  summary: 'Change recording details before it becomes an event',
  access: 'write',
  request: { example: { notes: 'Confirm the next review date.' } },
  response: { schema: ref('Recording') },
});
endpoint({
  tag: 'Recordings',
  method: 'post',
  path: '/v1/recordings/{id}/parts',
  operationId: 'recording-part',
  summary: 'Get an upload address for one part',
  access: 'write',
  description:
    'PUT the part’s bytes to the address. Asking again with the same index and hash is a retry; a different hash is 409 part_conflict.',
  request: { example: { index: 0, bytes: 1048576, sha256: 'a'.repeat(64) } },
  response: { schema: ref('RecordingPartTransfer') },
});
endpoint({
  tag: 'Recordings',
  method: 'post',
  path: '/v1/recordings/{id}/seal',
  operationId: 'seal-recording',
  summary: 'Seal a recording',
  access: 'write',
  description: 'Fixes the full list of parts and the duration. The server then joins the parts.',
  request: {
    example: { parts: [{ index: 0, bytes: 1048576, sha256: 'a'.repeat(64) }], durationMs: 60000 },
  },
  response: { schema: ref('Recording') },
});
endpoint({
  tag: 'Recordings',
  method: 'post',
  path: '/v1/recordings/{id}/finish',
  operationId: 'finish-recording',
  summary: 'Finish a live recording with what arrived',
  access: 'write',
  description: 'Not for an uploaded file: a cut file does not play.',
  response: { schema: ref('Recording') },
});
endpoint({
  tag: 'Recordings',
  method: 'delete',
  path: '/v1/recordings/{id}',
  operationId: 'discard-recording',
  summary: 'Discard a recording',
  access: 'write',
  description: 'Before its event exists. Erases everything the recording has.',
  response: { schema: ref('Recording') },
});
endpoint({
  tag: 'Recordings',
  method: 'post',
  path: '/v1/recordings/{id}/retry',
  operationId: 'retry-recording',
  summary: 'Try a failed step again',
  access: 'write',
  response: { schema: ref('Recording') },
});
endpoint({
  tag: 'Recordings',
  method: 'post',
  path: '/v1/recordings/{id}/log',
  operationId: 'log-recording-without-text',
  summary: 'Add a recording without text',
  access: 'write',
  description: 'After transcription failed: logs the event with the audio and no transcript.',
  response: { schema: ref('Recording') },
});
endpoint({
  tag: 'Recordings',
  method: 'get',
  path: '/v1/recordings/{id}/transcript',
  operationId: 'get-recording-transcript',
  summary: "Read a recording's transcript",
  access: 'read',
  description: 'The whole transcript in turns, a page at a time; pass nextAfter as after.',
  parameters: [{ in: 'query', name: 'after', schema: integer }],
  response: { schema: ref('RecordingTranscriptPage') },
});
endpoint({
  tag: 'Recordings',
  method: 'post',
  path: '/v1/recordings/{id}/playback',
  operationId: 'play-recording',
  summary: 'Get an address to play the audio',
  access: 'read',
  description: 'The address serves byte ranges, so a player can seek.',
  response: { schema: ref('RecordingPlayback') },
});
endpoint({
  tag: 'Recordings',
  method: 'post',
  path: '/v1/recordings/{id}/transcribe',
  operationId: 'transcribe-recording',
  summary: 'Transcribe a recording logged without text',
  access: 'write',
  response: { schema: ref('Recording') },
});
endpoint({
  tag: 'Recordings',
  method: 'put',
  path: '/v1/recordings/{id}/speakers',
  operationId: 'name-recording-speakers',
  summary: 'Name the speakers',
  access: 'write',
  description: 'Maps a label (speaker_0) to a person record or a plain name; null removes it.',
  request: {
    example: { speakers: { speaker_0: { recordId: recordingId }, speaker_1: { name: 'Dana' } } },
  },
  response: { schema: ref('Recording') },
});
endpoint({
  tag: 'Recordings',
  method: 'delete',
  path: '/v1/recordings/{id}/audio',
  operationId: 'erase-recording-audio',
  summary: "Erase a recording's audio",
  access: 'write',
  description: 'Keeps the event and its transcript. Erased audio cannot be brought back.',
  response: { schema: ref('Recording') },
});

const jobBrowserSecurity: NonNullable<OperationObject['security']> = [
  { secureSession: [] },
  { localSession: [] },
];
const jobAuthorSecurity: NonNullable<OperationObject['security']> = [
  ...jobBrowserSecurity,
  { cliBearer: [] },
];

endpoint({
  tag: 'Jobs',
  method: 'get',
  path: '/v1/automations',
  operationId: 'list-automations',
  summary: 'List visible automations',
  access: 'read',
  description:
    'Returns reusable plans, one-time jobs, calling automations and assigned questions. Completed pages through finished jobs. Setups returns unfinished requests for the credential’s workspace member.',
  parameters: [
    query('filter', 'Choose all, attention, active, completed or setups.', {
      type: 'string',
      enum: ['all', 'attention', 'active', 'completed', 'setups'],
      default: 'all',
    }),
    query('view', 'Select a workspace list view. This takes precedence over filter.', {
      type: 'string',
      enum: ['active', 'attention', 'completed', 'paused', 'archived', 'off'],
    }),
    query(
      'q',
      'Literal, case-insensitive search over visible titles, descriptions and record labels.',
      {
        type: 'string',
        maxLength: 160,
      },
    ),
    query('limit', 'Maximum items per page. Defaults to 30.', {
      type: 'integer',
      minimum: 1,
      maximum: 100,
      default: 30,
    }),
    query('cursor', 'Use nextCursor from the previous page with the same filters.', {
      type: 'string',
    }),
  ],
  response: { schema: ref('AutomationPage') },
});
endpoint({
  tag: 'Jobs',
  method: 'get',
  path: '/v1/automations/access-requests',
  operationId: 'automation-access-requests',
  summary: 'List account access requests for the signed-in owner',
  security: jobBrowserSecurity,
  access: 'read',
  description:
    'Returns still-pending decisions that explicitly request the current member’s account. Includes the exact review path for each request.',
  response: { schema: ref('AutomationAccessRequests') },
});
endpoint({
  tag: 'Jobs',
  method: 'get',
  path: '/v1/automations/capabilities',
  operationId: 'get-automation-capabilities',
  summary: 'Read authoring capabilities',
  access: 'read',
  description:
    'Returns available Jobs and Voice features, workspace time zone, object and line IDs, and tool access.',
  response: { schema: ref('AutomationCapabilities') },
});
endpoint({
  tag: 'Jobs',
  method: 'get',
  path: '/v1/automations/{kind}/{id}',
  operationId: 'get-automation',
  summary: 'Inspect an automation',
  access: 'read',
  description:
    'Returns the permitted component details and revision for an edit. The Voice usage list accepts a cursor.',
  parameters: [
    query('cursor', 'Continue reading Voice dependencies.', text),
    query('historyCursor', 'Continue reading changes prepared by this member.', text),
    query('limit', 'Maximum items per page.', bound(1, 100, 30)),
  ],
  response: { schema: ref('AutomationDetail') },
});
endpoint({
  tag: 'Jobs',
  method: 'get',
  path: '/v1/automations/requests/{id}/status',
  operationId: 'get-automation-status',
  summary: 'Resume a saved automation setup',
  security: jobAuthorSecurity,
  access: 'read',
  description:
    'Returns a request owned by the same workspace member, its current steps, review links and receipts.',
  response: { schema: ref('AutomationStatus') },
});
endpoint({
  tag: 'Jobs',
  method: 'post',
  path: '/v1/automations/prepare',
  operationId: 'prepare-automation',
  summary: 'Prepare or apply an automation',
  security: jobAuthorSecurity,
  access: 'write',
  description:
    'Creates or continues a typed request. A new phone agent with a complete after-call Job can be staged together. No-new-power changes apply after validation. New power needs the returned decision. Retry with the original idempotencyKey and identical body.',
  response: { status: 202, schema: ref('AutomationStatus') },
});
endpoint({
  tag: 'Jobs',
  method: 'post',
  path: '/v1/automations/changes',
  operationId: 'request-automation-change',
  summary: 'Apply a scoped automation change',
  security: jobAuthorSecurity,
  access: 'write',
  description:
    'Reversible changes apply immediately and return an undo reference when available. Permanent deletion and discarding captured work require an exact decision.',
  response: { status: 202, schema: ref('AutomationStatus') },
});
endpoint({
  tag: 'Jobs',
  method: 'post',
  path: '/v1/automations/requests/{id}/decision',
  operationId: 'decide-automation-change',
  summary: 'Decide an exact automation change',
  security: jobBrowserSecurity,
  access: 'write',
  description:
    'Requires a signed-in member in the browser and the exact reviewed impact and choices. An identical retry returns its durable receipt.',
  response: { schema: ref('AutomationChangeReceipt') },
});
endpoint({
  tag: 'Jobs',
  method: 'post',
  path: '/v1/automations/requests/{id}/setup-decision',
  operationId: 'decide-automation-setup',
  summary: 'Decide a combined phone and after-call setup',
  security: jobBrowserSecurity,
  access: 'write',
  description:
    'Requires the signed-in setup owner, the exact request revision, the Voice access and impact digests, and the Job access digest. The checked Voice and after-call plan publish together for the assigned line, or neither publishes. An identical retry returns the recorded result.',
  response: { schema: ref('AutomationStatus') },
});
endpoint({
  tag: 'Jobs',
  method: 'post',
  path: '/v1/automations/requests/{id}/preview',
  operationId: 'preview-automation',
  summary: 'Preview a component of a saved request',
  security: jobAuthorSecurity,
  access: 'write',
  description:
    'Previews an exact request revision without customer calls or messages. Read request status for queued preview results.',
  response: { status: 202, schema: ref('AutomationPreviewResult') },
});

endpoint({
  tag: 'Jobs',
  method: 'get',
  path: '/v1/job-plans/{planId}/authoring',
  operationId: 'get-job-plan-for-edit',
  summary: 'Read an editable Job plan definition',
  access: 'read',
  security: jobAuthorSecurity,
  parameters: [
    query('draftId', 'Exact pending draft to inspect. Omit to read the active version.', id),
  ],
  response: { schema: ref('JobPlanAuthoring') },
});
endpoint({
  tag: 'Jobs',
  method: 'post',
  path: '/v1/job-drafts',
  operationId: 'prepare-job-draft',
  summary: 'Prepare a Job draft for validation and browser review',
  access: 'write',
  security: jobAuthorSecurity,
  description:
    'Send a complete candidate. Target the current active version for a shared edit or supply revisesDraftId to refine a pending draft. CLI preparation requires editor or admin access.',
  parameters: [idempotency],
  request: {},
  response: { status: 202, schema: ref('JobDraftReference') },
  additionalResponses: {
    '409': response(
      'The base changed, the predecessor is closed, or the key was used for a different request.',
      ref('Error'),
    ),
  },
});
endpoint({
  tag: 'Jobs',
  method: 'get',
  path: '/v1/job-drafts/{draftId}',
  operationId: 'get-job-draft-status',
  summary: 'Read draft validation and review state',
  access: 'read',
  security: jobAuthorSecurity,
  response: { schema: ref('JobDraftStatus') },
});
endpoint({
  tag: 'Jobs',
  method: 'get',
  path: '/v1/job-drafts/{draftId}/review',
  operationId: 'get-job-draft-review',
  summary: 'Open the exact draft in a browser session',
  access: 'read',
  security: jobBrowserSecurity,
  response: { schema: ref('JobDraftReview') },
});
endpoint({
  tag: 'Jobs',
  method: 'post',
  path: '/v1/job-drafts/{draftId}/publish',
  operationId: 'publish-job-draft',
  summary: 'Publish the exact shared Job and its reviewed rules',
  access: 'write',
  security: jobBrowserSecurity,
  description:
    'An Editor or Admin publishes a validated draft. An account owner can confirm their own access using the review digest. A routing replacement needs a decision about pending work.',
  request: { example: {} },
  response: { schema: object({ versionId: id }) },
});
endpoint({
  tag: 'Jobs',
  method: 'post',
  path: '/v1/job-drafts/{draftId}/access',
  operationId: 'decide-job-draft-access',
  summary: 'Request access or decline a request',
  access: 'write',
  security: jobBrowserSecurity,
  request: { example: { action: 'request' } },
  response: { schema: object({ status: { type: 'string', enum: ['requested', 'declined'] } }) },
});
endpoint({
  tag: 'Jobs',
  method: 'post',
  path: '/v1/job-plans/{planId}/versions/{versionId}/restore',
  operationId: 'restore-job-plan-version',
  summary: 'Prepare a previous shared version for publication',
  access: 'write',
  security: jobBrowserSecurity,
  parameters: [idempotency],
  request: { example: { baseVersionId: '123e4567-e89b-12d3-a456-426614174000' } },
  response: { status: 202, schema: ref('JobDraftReference') },
});
endpoint({
  tag: 'Jobs',
  method: 'post',
  path: '/v1/job-drafts/{draftId}/approve',
  operationId: 'approve-job-draft',
  summary: 'Approve a shared Job through an existing review',
  access: 'write',
  security: jobBrowserSecurity,
  description: 'Existing review path. Use Publish for a draft and its start rules in one decision.',
  request: { example: {} },
  response: { schema: object({ versionId: id }) },
  additionalResponses: {
    '409': response('The saved base changed or the candidate cannot be approved.', ref('Error')),
  },
});
endpoint({
  tag: 'Jobs',
  method: 'post',
  path: '/v1/job-drafts/{draftId}/triggers',
  operationId: 'activate-job-draft-trigger',
  summary: 'Activate one trigger proposal on the approved version',
  access: 'admin',
  security: jobBrowserSecurity,
  request: { example: { index: 0 } },
  response: { status: 201, schema: object({ triggerId: id }) },
});
endpoint({
  tag: 'Jobs',
  method: 'post',
  path: '/v1/job-plans/{planId}/versions/{versionId}/preview',
  operationId: 'preview-job-version',
  summary: 'Queue a dry run of an exact Job plan version',
  access: 'write',
  security: jobAuthorSecurity,
  description: 'The sandbox reports reached effects. CLI previews require editor or admin access.',
  request: { example: { input: {} } },
  response: { status: 202, schema: ref('JobPreviewReport') },
});
endpoint({
  tag: 'Jobs',
  method: 'get',
  path: '/v1/job-plans/{planId}/versions/{versionId}/preview/{previewId}',
  operationId: 'get-job-preview',
  summary: 'Read the requesting member’s dry-run report',
  access: 'read',
  security: jobAuthorSecurity,
  response: { schema: ref('JobPreviewReport') },
});

export const contract: Document = {
  openapi: '3.2.0',
  info: {
    title: 'Retainer REST API',
    version: 'v1',
    description:
      'The workspace REST API for Retainer. Object names and field shapes depend on the workspace schema.',
  },
  servers: [
    { url: hostedServer, description: 'Hosted Retainer' },
    { url: localServer, description: 'Local Docker Compose' },
  ],
  security: [{ bearerAuth: [] }],
  paths,
  components: {
    securitySchemes: {
      bearerAuth: { type: 'http', scheme: 'bearer', description: 'A workspace API key.' },
      cliBearer: {
        type: 'http',
        scheme: 'bearer',
        description: 'A first-party Retainer CLI workspace login.',
      },
      recorderBearer: {
        type: 'http',
        scheme: 'bearer',
        description: 'A first-party recorder access token.',
      },
      secureSession: {
        type: 'apiKey',
        in: 'cookie',
        name: '__Secure-retainer.session_token',
        description: 'The signed-in web session over HTTPS.',
      },
      localSession: {
        type: 'apiKey',
        in: 'cookie',
        name: 'retainer.session_token',
        description: 'The signed-in web session for local HTTP.',
      },
    },
    schemas,
    responses: {
      Unauthorized: response(
        'The workspace API key is missing, invalid, or revoked.',
        ref('Error'),
      ),
      ApiError: response('The request failed. Read error.code and error.message.', ref('Error')),
    },
  },
};
