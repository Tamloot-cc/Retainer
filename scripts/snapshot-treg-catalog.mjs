#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { TREG_ORIGIN, TREG_ROUTES, tregRouteSettings } from '../packages/runner/src/treg-routes.ts';

async function readRoute(id) {
  const response = await fetch(new URL(`/catalog/endpoints/${id}`, TREG_ORIGIN), {
    redirect: 'error',
    signal: AbortSignal.timeout(20_000),
  });
  if (!response.ok) throw new Error(`${id}: catalog returned HTTP ${response.status}`);
  const { endpoint, routing } = await response.json();
  if (
    endpoint?.id !== id ||
    endpoint.method !== 'POST' ||
    typeof endpoint.name !== 'string' ||
    typeof endpoint.summary !== 'string' ||
    !endpoint.input?.body ||
    !Array.isArray(routing?.contract?.identity) ||
    !routing?.plan?.length
  ) {
    throw new Error(`${id}: unexpected routed catalog entry`);
  }

  const settings = tregRouteSettings(id);
  const cheapest = routing.plan
    .filter(
      (entry) =>
        Number.isFinite(entry.usd) && !settings.exclude?.includes(entry.endpoint_id.split('.')[0]),
    )
    .reduce((lowest, entry) => (!lowest || entry.usd < lowest.usd ? entry : lowest), null);
  if (!cheapest) throw new Error(`${id}: no priced provider in the route plan`);
  const unit =
    cheapest.cost.unit === 'row' || cheapest.cost.type === 'per_result'
      ? 'per row'
      : cheapest.cost.type === 'per_success'
        ? 'per hit'
        : 'per call';
  const example = endpoint.test_request?.body;
  const body = Object.fromEntries(
    Object.entries(endpoint.input.body).map(([name, parameter]) => [
      name,
      {
        ...parameter,
        required: parameter.required ?? false,
        ...(example && Object.hasOwn(example, name) ? { example: example[name] } : {}),
      },
    ]),
  );
  return {
    id,
    settings,
    plan: routing.plan,
    entry: {
      name: endpoint.name,
      summary: endpoint.summary,
      from: `$${cheapest.usd} ${unit}`,
      params: { body, identity: routing.contract.identity, ...(example ? { example } : {}) },
    },
  };
}

// Read only the public catalog, with no credentials or paid calls.
const entries = [];
for (let start = 0; start < TREG_ROUTES.length; start += 8) {
  entries.push(...(await Promise.all(TREG_ROUTES.slice(start, start + 8).map(readRoute))));
}
for (const { id, settings, plan } of entries) {
  console.log(JSON.stringify({ id, settings, plan }));
}
const output = fileURLToPath(new URL('../packages/runner/src/treg-catalog.json', import.meta.url));
const snapshot = Object.fromEntries(entries.map(({ id, entry }) => [id, entry]));
const formatted = execFileSync('pnpm', ['exec', 'biome', 'format', '--stdin-file-path', output], {
  input: JSON.stringify(snapshot),
});
writeFileSync(output, formatted);
