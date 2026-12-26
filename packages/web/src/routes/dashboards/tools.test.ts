import {
  type FieldView,
  dashboardValue as plainValue,
  type SchemaDescription,
} from '@retainer/shared';
import { expect, it, vi } from 'vitest';
import { englishI18n } from '../../locales/i18n.js';
import { dashboardTools, isDashboardResult } from './tools.js';

const field = (type: FieldView['type'], settings = {}) => ({ type, settings }) as FieldView;

it('converts composite values, options and relations for display', () => {
  expect(plainValue({ amountMicros: -12_500_000, currency: 'EUR' })).toEqual({
    amount: -12.5,
    currency: 'EUR',
  });
  expect(plainValue({ first: 'Dana', last: 'Doe' })).toBe('Dana Doe');
  expect(plainValue({ primary: 'dana@example.test', additional: [] }, field('emails'))).toBe(
    'dana@example.test',
  );
  expect(plainValue({ primary: { number: '+15551234567' }, additional: [] }, field('phones'))).toBe(
    '+15551234567',
  );
  expect(
    plainValue({ primary: { url: 'https://dana.example' }, additional: [] }, field('links')),
  ).toBe('https://dana.example');
  expect(plainValue({ primary: null, additional: [] }, field('emails'))).toBeNull();
  const options = [
    { value: 'open', label: 'In progress' },
    { value: 'won', label: 'Won' },
  ];
  expect(plainValue('open', field('select', { options }))).toBe('In progress');
  expect(plainValue(['open', 'won'], field('multi_select', { options }))).toBe('In progress, Won');
  expect(
    plainValue('company-1', field('relation'), {
      'company-1': { id: 'company-1', label: 'Acme', object: 'company' },
    }),
  ).toBe('Acme');
  expect(plainValue('company-1', field('relation'))).toBeNull();
});

it('projects record fields and group measures under the program’s aliases', async () => {
  const api = {
    queryRecords: vi.fn().mockResolvedValue({
      records: [
        {
          id: 'deal-1',
          label: 'Renewal',
          object: 'deal',
          fields: {
            amount: { amountMicros: 3_000_000, currency: 'USD' },
            other: 'Omit',
            stage: 'lead',
          },
        },
      ],
    }),
    aggregate: vi.fn().mockResolvedValue({
      total: 1,
      values: [{ field: 'amount', op: 'sum', as: 'pipeline', value: null, mixedCurrencies: true }],
      groups: [
        {
          value: 'lead',
          label: 'Lead',
          total: 1,
          values: [
            {
              field: 'amount',
              op: 'sum',
              as: 'pipeline',
              value: { amountMicros: 3_000_000, currency: 'USD' },
            },
          ],
        },
      ],
      tooManyGroups: true,
    }),
  };
  const schema = {
    objects: [
      {
        nameSingular: 'deal',
        fields: [
          {
            ...field('select', { options: [{ value: 'lead', label: 'Lead' }] }),
            name: 'stage',
          },
        ],
      },
    ],
  } as SchemaDescription;
  const reads = dashboardTools(api, schema, englishI18n());
  const result = await reads.query_records({
    object: 'deal',
    fields: { dealAmount: 'amount', stageName: 'stage' },
  });
  expect(isDashboardResult(result)).toBe(true);
  expect(isDashboardResult({ records: [] })).toBe(false);
  expect(result).toEqual({
    records: [
      {
        id: 'deal-1',
        label: 'Renewal',
        dealAmount: { amount: 3, currency: 'USD' },
        stageName: 'Lead',
      },
    ],
  });
  expect(api.queryRecords).toHaveBeenCalledWith('deal', {
    include: ['relationReferences', 'memberReferences'],
  });
  expect(
    await reads.aggregate_records({
      object: 'deal',
      groupBy: 'stage',
      aggregates: [{ field: 'amount', op: 'sum', as: 'pipeline' }],
    }),
  ).toEqual({
    total: 1,
    values: { pipeline: { mixedCurrencies: true } },
    groups: [{ value: 'lead', label: 'Lead', total: 1, pipeline: { amount: 3, currency: 'USD' } }],
    tooManyGroups: true,
  });
});

it('names the sources of an event breakdown, never an extension’s ID', async () => {
  const group = (value: string | null, label: string) => ({ value, label, total: 1, values: [] });
  const api = {
    queryRecords: vi.fn(),
    aggregate: vi.fn().mockResolvedValue({
      total: 3,
      values: [],
      groups: [
        group('voice_agent', 'voice_agent'),
        group('source:0a2e53b7-0000-4000-8000-000000000000', 'Acme'),
        group(null, 'No value'),
      ],
    }),
  };
  const reads = dashboardTools(api, { objects: [] } as unknown as SchemaDescription, englishI18n());
  expect(await reads.aggregate_records?.({ object: 'event', groupBy: 'channel' })).toMatchObject({
    groups: [{ label: 'Automation' }, { label: 'Integration · Acme' }, { label: 'No value' }],
  });
});

it('keeps the option labels of a record’s own channel field', async () => {
  const api = {
    queryRecords: vi.fn(),
    aggregate: vi.fn().mockResolvedValue({
      total: 1,
      values: [],
      groups: [{ value: 'zoom', label: 'Zoom referrals', total: 1, values: [] }],
    }),
  };
  const schema = {
    objects: [{ nameSingular: 'deal', namePlural: 'deals', class: 'entity', fields: [] }],
  } as unknown as SchemaDescription;
  const reads = dashboardTools(api, schema, englishI18n());
  expect(await reads.aggregate_records?.({ object: 'deal', groupBy: 'channel' })).toMatchObject({
    groups: [{ label: 'Zoom referrals' }],
  });
});
