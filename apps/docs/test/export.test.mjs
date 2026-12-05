import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { docsSearchClient } from '../lib/search-client.ts';

test('the docs link to the changelog and entries render newest first', async () => {
  const docs = await readFile('out/docs/index.html', 'utf8');
  assert.match(docs, /href="\/changelog\/"[^>]*>Changelog<\/a>/);

  const changelog = await readFile('out/changelog/index.html', 'utf8');
  assert.match(changelog, /<h1[^>]*>Changelog<\/h1>/);
  const dates = [...changelog.matchAll(/<time[^>]*datetime="(\d{4}-\d{2}-\d{2})"/gi)].map(
    ([, date]) => date,
  );
  assert.ok(dates.length > 0);
  assert.deepEqual(dates, dates.toSorted().reverse());
  assert.ok(!dates.includes('2026-11-18'));
  assert.ok(!dates.includes('2026-11-19'));
  assert.match(changelog, /<nav aria-label="On this page"/);
  const entryLinks = [...changelog.matchAll(/href="#(\d{4}-\d{2}-\d{2})"/g)].map(
    ([, date]) => date,
  );
  assert.deepEqual([...new Set(entryLinks)], dates);
  for (const date of dates) {
    assert.match(changelog, new RegExp(`<h3[^>]*id="${date}"`));
  }
  assert.match(changelog, /Build live dashboards from chat/);
  assert.doesNotMatch(changelog, /github\.com\/Tamloot-cc\/Retainer\/pull\//i);
});

test('the static export uses the docs origin for social images and Markdown', async () => {
  const origin = process.env.RETAINER_DOCS_ORIGIN ?? 'https://docs.retainer.tamloot.cc';
  for (const slug of ['hosted', 'api/workspace/get-caller']) {
    const html = await readFile(`out/docs/${slug}/index.html`, 'utf8');
    const image = `/og/docs/${slug}/image.png`;
    assert.ok(html.includes(`property="og:image" content="${new URL(image, origin)}"`), slug);
    const markdown = new URL(`/llms.mdx/docs/${slug}.md`, origin);
    assert.ok(html.includes(`type="text/markdown" href="${markdown}"`), slug);
    const png = await readFile(`out${image}`);
    assert.equal(png.subarray(1, 4).toString(), 'PNG');
    assert.equal(png.readUInt32BE(16), 1200);
    assert.equal(png.readUInt32BE(20), 630);
  }
});

test('the exported index finds onboarding and exact endpoints and supports section filters', async () => {
  const data = await readFile('out/search-index.json');
  const from = `data:application/json;base64,${data.toString('base64')}`;
  const all = docsSearchClient({ from });
  assert.equal((await all.search('self host'))[0]?.url, '/docs/self-hosted');
  assert.equal((await all.search('GET /v1/me'))[0]?.url, '/docs/api/workspace/get-caller');
  assert.equal(
    (await all.search('GET /v1/recorder/me'))[0]?.url,
    '/docs/api/recordings/get-recorder-identity',
  );

  const mcp = docsSearchClient({ from, tag: 'mcp' });
  const hits = await mcp.search('describe_schema');
  assert.equal(hits[0]?.url, '/docs/mcp/tool-reference');
  assert.ok(hits.every(({ url }) => url === '/docs/mcp' || url.startsWith('/docs/mcp/')));
});

test('the cross-type event query exports its shared sort fields and event records', async () => {
  const contract = JSON.parse(await readFile('out/openapi.json', 'utf8'));
  const query = contract.paths['/v1/events/query'].post;
  const { schemas } = contract.components;
  const request = query.requestBody.content['application/json'].schema;
  assert.deepEqual(request.properties.sort.items.properties.field.enum, [
    'occurredAt',
    'channel',
    'externalId',
    'id',
    'createdAt',
    'updatedAt',
  ]);
  assert.equal(
    query.responses['200'].content['application/json'].schema.$ref,
    '#/components/schemas/EventPage',
  );
  assert.equal(schemas.EventPage.properties.records.items.$ref, '#/components/schemas/EventRecord');
  assert.ok(schemas.EventRecord.required.includes('type'));
  assert.ok(schemas.EventRecord.required.includes('event'));
  const queryObject = contract.paths['/v1/objects/{object}/query'].post;
  assert.deepEqual(queryObject.responses['200'].content['application/json'].schema.anyOf, [
    { $ref: '#/components/schemas/RecordPage' },
    { $ref: '#/components/schemas/EventPage' },
  ]);
  assert.match(queryObject.description, /POST \/v1\/events\/query/);
});

test('event claims require their historical fact status in the OpenAPI contract', async () => {
  const contract = JSON.parse(await readFile('out/openapi.json', 'utf8'));
  const claims = contract.paths['/v1/events/{id}/claims'].get;
  const { facts } = claims.responses['200'].content['application/json'].schema.properties;
  assert.equal(facts.items.$ref, '#/components/schemas/HistoricalFact');
  const status = contract.components.schemas.HistoricalFact.allOf.find((branch) =>
    branch.required?.includes('status'),
  );
  assert.ok(status, 'historical facts require status');
  assert.deepEqual(status.properties.status.enum, ['current', 'retracted', 'superseded', 'ended']);
});

test('file responses can extend the generated metadata schema with an ID and state', async () => {
  const contract = JSON.parse(await readFile('out/openapi.json', 'utf8'));
  assert.notEqual(contract.components.schemas.FileMetadata.additionalProperties, false);
  for (const [path, method] of [
    ['/v1/files/{id}', 'get'],
    ['/v1/files/{id}/finalize', 'post'],
  ]) {
    const response = contract.paths[path][method].responses['200'].content['application/json'];
    assert.equal(response.schema.allOf[0].$ref, '#/components/schemas/FileMetadata');
    assert.ok(response.schema.allOf[1].required.includes('id'));
  }
});

test('the timeline and review queue export typed items', async () => {
  const contract = JSON.parse(await readFile('out/openapi.json', 'utf8'));
  const { TimelineItem, ReviewQueue, MergeSuggestion, UnresolvedParticipant } =
    contract.components.schemas;
  assert.deepEqual(
    TimelineItem.oneOf.map(({ properties, required }) => {
      assert.ok(required.includes('kind') && required.includes('at'));
      return properties.kind.const;
    }),
    ['entry', 'event', 'field_change', 'fact'],
  );
  assert.equal(
    ReviewQueue.properties.mergeSuggestions.items.$ref,
    '#/components/schemas/MergeSuggestion',
  );
  assert.equal(
    ReviewQueue.properties.unresolvedParticipants.items.$ref,
    '#/components/schemas/UnresolvedParticipant',
  );
  assert.ok(MergeSuggestion.required.includes('id'));
  assert.ok(UnresolvedParticipant.required.includes('eventId'));
});

test('fact pages identify their target and record deletion requires the cascade IDs', async () => {
  const contract = JSON.parse(await readFile('out/openapi.json', 'utf8'));
  const { FactsPage, DeleteRecord } = contract.components.schemas;
  const [record, profile] = FactsPage.allOf[0].anyOf;
  assert.deepEqual(record.required, ['record']);
  assert.deepEqual(record.not.required, ['profile']);
  assert.deepEqual(profile.required, ['profile']);
  assert.deepEqual(profile.not.required, ['record']);
  assert.ok(DeleteRecord.required.includes('deletedRecordIds'));
});

test('event reads, record links, and schema history expose their concrete response shapes', async () => {
  const contract = JSON.parse(await readFile('out/openapi.json', 'utf8'));
  const eventRead = contract.paths['/v1/events/{id}'].get;
  assert.equal(
    eventRead.responses['200'].content['application/json'].schema.$ref,
    '#/components/schemas/EventRead',
  );
  const schemas = contract.components.schemas;
  assert.ok(schemas.EventRead.required.includes('event'));
  const eventLink = contract.paths['/v1/events/{id}/links'].post;
  const linkSchema = eventLink.responses['200'].content['application/json'].schema;
  assert.deepEqual(linkSchema.allOf[0], { $ref: '#/components/schemas/LinkableRecord' });
  assert.deepEqual(schemas.LinkableRecord.oneOf, [
    { $ref: '#/components/schemas/EventRead' },
    { $ref: '#/components/schemas/CalendarEntryRead' },
  ]);
  assert.deepEqual(schemas.CalendarEntryRead.allOf[1].required, ['calendar']);
  assert.ok(linkSchema.allOf[1].required.includes('added'));
  for (const path of [
    '/v1/events/{id}/participants/{participantId}',
    '/v1/events/{id}/about/{recordId}',
  ]) {
    const unlink = contract.paths[path].delete;
    assert.equal(
      unlink.responses['200'].content['application/json'].schema.$ref,
      '#/components/schemas/LinkableRecord',
    );
  }
  assert.equal(
    schemas.SchemaChange.properties.operations.items.$ref,
    '#/components/schemas/SchemaDiffOperation',
  );
  assert.equal(
    schemas.SchemaChange.properties.request.items.$ref,
    '#/components/schemas/SchemaOperation',
  );
});

test('the CLI section and SDK reference are exported and searchable', async () => {
  const cli = await readFile('out/docs/cli/index.html', 'utf8');
  const sdk = await readFile('out/docs/sdk/index.html', 'utf8');
  assert.match(cli, /href="\/docs\/cli\/approvals\//);
  assert.match(cli, /href="\/docs\/cli\/commands\//);
  assert.match(sdk, /href="\/docs\/api\/records\/query-records\//);

  const commandReference = await readFile('out/llms.mdx/docs/cli/commands.md', 'utf8');
  const { commandGroups } = await import('../../../packages/cli/src/commands.ts');
  for (const { commands } of commandGroups) {
    for (const [name, args] of commands) {
      assert.ok(commandReference.includes(`### \`${name}\``), name);
      assert.ok(commandReference.includes(`retainer ${name}${args ? ` ${args}` : ''}\n`), name);
    }
  }

  const sdkReference = await readFile('out/llms.mdx/docs/sdk.md', 'utf8');
  assert.match(sdkReference, /### RetainerClientOptions[\s\S]*\x60baseUrl\x60/);
  assert.match(sdkReference, /Keep workspace API keys on the server/);

  const data = await readFile('out/search-index.json');
  const from = `data:application/json;base64,${data.toString('base64')}`;
  const cliSearch = docsSearchClient({ from, tag: 'cli' });
  const apiSearch = docsSearchClient({ from, tag: 'api' });
  assert.ok(
    (await cliSearch.search('key create')).some(({ url }) => url.includes('/docs/cli/commands')),
  );
  assert.ok(
    (await apiSearch.search('RetainerClientOptions')).some(({ url }) => url.includes('/docs/sdk')),
  );
});
