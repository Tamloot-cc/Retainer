import { readFileSync } from 'node:fs';
import { defineExtension } from '@retainer/extension';
import { expect, it } from 'vitest';
import { parseExtensionCompatibility } from '../version.js';
import { extensionAdmission } from './compatibility.js';

const vectors = JSON.parse(
  readFileSync(
    new URL('../../../../scripts/fixtures/extension-compatibility-vectors.json', import.meta.url),
    'utf8',
  ),
) as {
  name: string;
  manifest: object;
  digest: string;
  metadata: object;
  expected: { invalid?: boolean; runnable?: boolean; selectable?: boolean; reason?: string | null };
}[];

const fixture = {
  manifestVersion: 1,
  universalId: '8dbe12ac-96dd-438d-a6c9-b5ba3040c328',
  name: 'compatibility-fixture',
  version: '1.0.0',
  description: 'Compatibility fixture',
  packageDigest: 'b'.repeat(64),
  runtimeVersion: 'node24',
  protocolVersion: 1,
  execution: 'standalone',
  requestedActor: 'integration',
  scopes: ['read'],
  connection: 'workspace',
  createPeople: 'never',
  onSourceDelete: 'keep',
  settings: {},
  views: [],
  functions: [],
};

it.each(vectors)('$name', ({ manifest, digest, metadata, expected }) => {
  const evaluate = () => {
    const defined = defineExtension({ ...fixture, ...manifest });
    const admission = extensionAdmission(defined, digest, parseExtensionCompatibility(metadata));
    return {
      runnable: admission !== 'unsupported',
      selectable: admission === 'selectable',
      reason:
        admission !== 'unsupported'
          ? null
          : defined.runtimeContract !== undefined
            ? 'unsupported contract'
            : 'unmatched legacy declaration',
    };
  };
  if (expected.invalid) expect(evaluate).toThrow();
  else expect(evaluate()).toEqual(expected);
});
