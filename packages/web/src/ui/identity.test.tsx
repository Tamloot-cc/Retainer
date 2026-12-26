import { type FieldView, type ObjectView, RESEND_INBOX_REGISTRATION_ID } from '@retainer/shared';
import { fireEvent, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { actorName } from '../provenance/actor.js';
import { ActorBadge, ActorMark, SourceBadge } from '../provenance/index.js';
import { displayValue, eventColumnField, typedValue } from '../routes/events/event-list.js';
import { eventChannelLabel } from '../routes/state.js';
import { describeClause } from '../routes/views/list-state.js';
import { describeFilter } from '../routes/views/settings-summary.js';
import { isolatedName, renderLocalized as render } from '../test-render.js';
import { categoryColor, objectColor } from './colors.js';
import { initials, ObjectIcon, RecordAvatar } from './identity.js';
import { recordCategory } from './record-colors.js';

const stage = {
  name: 'stage',
  label: 'Stage',
  type: 'select',
  settings: { options: [{ value: 'qualified', label: 'Qualified' }] },
} as FieldView;
const deal = { nameSingular: 'deal', labelSingular: 'Deal', fields: [stage] } as ObjectView;

describe('record and source identity', () => {
  it('keeps a person’s color across a rename and renders readable initials', () => {
    const view = render(<RecordAvatar id="person-1" name="Alex Morgan" object="person" large />);
    const before = view.container.firstElementChild?.getAttribute('data-color');
    expect(view.container.querySelector('[data-initials="AM"]')).toBeTruthy();
    view.rerender(<RecordAvatar id="person-1" name="Alex Rivera" object="person" />);
    expect(view.container.firstElementChild?.getAttribute('data-color')).toBe(before);
    expect(view.container.querySelector('[data-initials="AR"]')).toBeTruthy();
    expect(initials('  שָׁנִי  כהן ')).toBe('שכ');
    expect(initials('')).toBe('?');
  });

  it('shares object identity between an icon and a record tile', () => {
    const view = render(
      <>
        <ObjectIcon name="company" />
        <RecordAvatar id="c1" name="Acme" object="company" />
      </>,
    );
    const colors = [...view.container.querySelectorAll('[data-color]')].map((node) =>
      node.getAttribute('data-color'),
    );
    expect(colors).toEqual([objectColor('company'), objectColor('company')]);
    expect(view.container.querySelector('[data-initials]')).toBeNull();
  });

  it('uses an event icon even for an event whose name matches a person object', () => {
    const view = render(
      <RecordAvatar id="event-1" name="Meeting" object="person" objectClass="event" />,
    );
    expect(view.container.querySelector('[data-initials]')).toBeNull();
    expect(view.container.querySelector('svg')).toBeTruthy();
  });

  it('preserves actor identity when its display name changes', () => {
    const actor = { type: 'agent' as const, id: 'inbox', name: 'Inbox agent' };
    const view = render(<ActorBadge actor={actor} />);
    const before = view.container.firstElementChild?.getAttribute('data-color');
    view.rerender(<ActorBadge actor={{ ...actor, name: 'Research agent' }} />);
    expect(view.container.firstElementChild?.getAttribute('data-color')).toBe(before);
    expect(view.container.textContent).toContain('Research agent');
    expect(view.container.textContent).toContain('agent');
  });

  it.each(['agent', 'integration', 'user', 'system'] as const)(
    'shows only an icon for a %s and names it in the tooltip',
    async (type) => {
      const view = render(<ActorMark actor={{ type, id: 'a1', name: 'Front desk' }} />);
      expect(view.container.textContent).toBe('');
      fireEvent.click(screen.getByRole('button', { name: `Front desk · ${type}` }));
      expect((await screen.findByRole('tooltip')).textContent).toBe(`Front desk · ${type}`);
    },
  );

  it('never shows an ID a machine made', () => {
    const uuid = '01a2aeb0-a3fe-7f36-8c94-23064a24ba65';
    const view = render(
      <ActorBadge
        actor={{ type: 'agent', id: uuid, name: 'Front desk', via: `voice_agent:${uuid}:${uuid}` }}
      />,
    );
    expect(view.container.textContent).toBe('Front desk· agent');
    for (const id of [uuid, 'Zk3vQ9sXb1LmT7RwYc5NdE2HfJ8GpA4U']) {
      view.rerender(<ActorBadge actor={{ type: 'agent', id }} />);
      expect(view.container.textContent).toBe('agent');
    }
    const named = { type: 'agent' as const, id: 'a1', name: `Retainer agent for ${uuid}` };
    view.rerender(<ActorBadge actor={named} />);
    expect(view.container.textContent).toBe('agent');
    view.rerender(<ActorMark actor={named} />);
    expect(screen.getByRole('button', { name: 'agent' })).toBeTruthy();
    // The account menu names the signed-in person the same way.
    expect(actorName({ type: 'user', id: uuid }, view.i18n)).toBe('user');
    view.rerender(
      <ActorBadge actor={{ type: 'user', id: 'u1', name: 'Dana', via: 'Retainer CLI' }} />,
    );
    expect(view.container.textContent).toContain(
      `${isolatedName('Dana')}, through ${isolatedName('Retainer CLI')}`,
    );
  });

  it('names an event source instead of its stored channel', () => {
    const { i18n } = render(<span />);
    expect(eventChannelLabel(`source:${RESEND_INBOX_REGISTRATION_ID}`, i18n)).toBe('Resend Inbox');
    expect(eventChannelLabel('source:0a2e53b7-0000-4000-8000-000000000000', i18n)).toBe(
      'Integration',
    );
    expect(eventChannelLabel('voice_agent', i18n)).toBe('Automation');
    expect(eventChannelLabel('slack', i18n)).toBe('slack');
  });

  it.each(['en', 'he'] as const)('filters by a source under the name shown in %s', (locale) => {
    const { i18n } = render(<span />, { locale });
    const source = eventColumnField({ objects: [] }, 'channel', i18n);
    const resend = `source:${RESEND_INBOX_REGISTRATION_ID}`;
    for (const channel of [resend, 'zoom', 'voice_agent', 'slack']) {
      const shown = displayValue(source, channel, i18n);
      expect(typedValue(source, shown, i18n)).toBe(channel);
      expect(typedValue(source, channel, i18n)).toBe(channel);
      const clause = { field: 'channel', operator: 'eq', value: channel };
      expect(describeClause(clause, source, undefined, undefined, i18n).value).toBe(shown);
      expect(
        describeFilter({ channel }, { fields: [source] } as ObjectView, undefined, i18n),
      ).toContain(String(shown));
    }
    expect(typedValue(source, ' resend inbox ', i18n)).toBe(resend);
    // A workspace's own text field keeps what was typed.
    const own = { ...source, name: 'platform' };
    expect(typedValue(own, 'Zoom', i18n)).toBe('Zoom');
    expect(displayValue(own, 'zoom', i18n)).toBe('zoom');
  });

  it('uses the event object color for source attribution', () => {
    const view = render(<SourceBadge type="meeting" label="Meeting" />);
    expect(view.container.firstElementChild?.getAttribute('data-color')).toBe(
      objectColor('meeting'),
    );
    expect(view.container.textContent).toBe('Meeting');
  });
});

describe('calendar category identity', () => {
  it('matches the select tag’s color and describes the category without inferring status', () => {
    expect(recordCategory(deal, { fields: { stage: 'qualified' } })).toEqual({
      color: categoryColor('qualified'),
      label: 'Stage: Qualified',
    });
  });

  it('uses the next populated select and falls back to object identity for unknown/empty values', () => {
    const second = { ...stage, name: 'segment', label: 'Segment' };
    expect(
      recordCategory(
        { ...deal, fields: [stage, second] },
        { fields: { stage: 'deleted', segment: 'qualified' } },
      ).label,
    ).toBe('Segment: Qualified');
    for (const value of ['deleted', null, undefined]) {
      expect(recordCategory(deal, { fields: { stage: value } })).toEqual({
        color: objectColor('deal'),
        label: 'Deal',
      });
    }
  });
});
