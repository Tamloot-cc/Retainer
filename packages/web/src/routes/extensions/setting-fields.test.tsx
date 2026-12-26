import { TAMLOOT_REGISTRATION_ID } from '@retainer/extension';
import { cleanup, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createUiI18n } from '../../locales/i18n.js';

import { renderLocalized } from '../../test-render.js';
import { extensionText } from './manifest-copy.js';
import { runDetails } from './run-details.js';
import { SettingFields } from './setting-fields.js';

const release = {
  manifest: {
    name: 'tamloot',
    settings: {
      createPeople: {
        type: 'string',
        level: 'installation',
        required: true,
        default: 'everyone',
        options: ['everyone', 'never', 'known_only'],
        label: 'Which meetings to import',
      },
    },
  },
} as never;

afterEach(cleanup);
describe('SettingFields', () => {
  it('explains each choice of which meetings to import', async () => {
    const onChange = vi.fn();
    renderLocalized(
      <SettingFields
        release={release}
        registrationId={TAMLOOT_REGISTRATION_ID}
        values={{ createPeople: 'everyone' }}
        secrets={{}}
        references={{}}
        onChange={onChange}
        onSecret={() => {}}
      />,
    );
    expect(screen.getAllByRole('radio')).toHaveLength(3);
    await userEvent.click(
      screen.getByRole('radio', { name: /Only meetings with people you already have/ }),
    );
    expect(onChange).toHaveBeenCalledWith('createPeople', 'known_only');
  });
  it('falls back to a menu for an extension without its own words', () => {
    renderLocalized(
      <SettingFields
        release={release}
        registrationId="other"
        values={{ createPeople: 'everyone' }}
        secrets={{}}
        references={{}}
        onChange={() => {}}
        onSecret={() => {}}
      />,
    );
    expect(screen.queryAllByRole('radio')).toHaveLength(0);
  });
});
describe('Tamloot words', () => {
  it('translates known manifest text and keeps text it does not know', () => {
    const he = createUiI18n('he');
    expect(extensionText(TAMLOOT_REGISTRATION_ID, 'Days of history', he)).not.toBe(
      'Days of history',
    );
    expect(extensionText(TAMLOOT_REGISTRATION_ID, 'Something newer', he)).toBe('Something newer');
  });
  it('names a run for what it did', () => {
    const run = { functionName: 'sync-session', state: 'succeeded', kind: 'job' } as never;
    expect(runDetails(TAMLOOT_REGISTRATION_ID, run).title).toBe('Import a meeting');
  });
});
