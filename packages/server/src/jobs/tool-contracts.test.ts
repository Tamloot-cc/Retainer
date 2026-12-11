import { describe, expect, it } from 'vitest';
import { changedJobAccount } from './tool-contracts.js';

const binding = {
  provider: 'google-calendar',
  installationId: '00000000-0000-4000-8000-000000000001',
  registrationId: '00000000-0000-4000-8000-000000000002',
  connectionId: '00000000-0000-4000-8000-000000000003',
  ownerId: '00000000-0000-4000-8000-000000000004',
  generation: 1,
  releaseDigest: 'a',
};

describe('changedJobAccount', () => {
  it('ignores a new release and the provider name', () => {
    expect(
      changedJobAccount(
        [binding],
        [{ ...binding, releaseDigest: 'b', provider: binding.registrationId }],
      ),
    ).toBeNull();
  });

  it('names an account that was reconnected, replaced or dropped', () => {
    const changed = { registrationId: binding.registrationId, provider: 'google-calendar' };
    expect(changedJobAccount([binding], [{ ...binding, generation: 2 }])).toEqual(changed);
    expect(
      changedJobAccount(
        [binding],
        [{ ...binding, connectionId: '00000000-0000-4000-8000-000000000009' }],
      ),
    ).toEqual(changed);
    expect(changedJobAccount([binding], [])).toEqual(changed);
    expect(changedJobAccount([], [binding])).toEqual(changed);
  });
});
