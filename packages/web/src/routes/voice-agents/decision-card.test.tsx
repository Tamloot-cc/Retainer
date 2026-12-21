import type { VoicePublicationReview } from '@retainer/sdk';
import { within } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { renderLocalized as render } from '../../test-render.js';
import { VoiceDecisionButtons } from './decision-card.js';

vi.mock('@tanstack/react-router', async (original) =>
  (await import('../extensions/test-router.js')).mockRouter(original),
);

const denied = { ok: false as const, code: 'forbidden' };
const allowed = { ok: true as const };
const base: VoicePublicationReview = {
  accessDigest: 'digest',
  missingOwners: [],
  declinedOwners: [],
  requested: false,
  impactDigest: null,
  actions: { publish: denied, request: denied, allow: denied, decline: denied, review: denied },
  lines: [],
  followUps: 0,
  outbound: 0,
};

it.each([
  ['proposer', { publish: allowed }, ['Turn on'], ['Turn on']],
  ['admin', { request: allowed }, ['Ask Dana for access'], ['Ask Dana for access']],
  ['asked owner', { allow: allowed, decline: allowed }, ['Allow', 'Decline'], ['Allow', 'Decline']],
  ['read-only owner', {}, [], []],
  ['CLI caller', {}, [], []],
  [
    'open request',
    { review: allowed, allow: allowed, decline: allowed },
    ['Review'],
    ['Allow', 'Decline'],
  ],
] as const)(
  'shows the server actions for %s on the proposal, build and decision page',
  (_case, actions, expected, inside) => {
    const review = { ...base, requestId: 'request', actions: { ...base.actions, ...actions } };
    const { container } = render(
      <>
        <section aria-label="Proposal">
          <VoiceDecisionButtons
            review={review}
            edit={false}
            others="Dana"
            busy={false}
            onAction={() => {}}
          />
        </section>
        <section aria-label="Build">
          <VoiceDecisionButtons
            review={review}
            edit={false}
            others="Dana"
            busy={false}
            onAction={() => {}}
          />
        </section>
        <section aria-label="Decision">
          <VoiceDecisionButtons
            review={review}
            edit={false}
            others="Dana"
            busy={false}
            reviewing
            onAction={() => {}}
          />
        </section>
      </>,
    );
    for (const [surface, labels] of [
      ['Proposal', expected],
      ['Build', expected],
      ['Decision', inside],
    ] as const) {
      const region = within(container).getByRole('region', { name: surface });
      expect([...region.querySelectorAll('button,a')].map((node) => node.textContent)).toEqual(
        labels,
      );
    }
  },
);
