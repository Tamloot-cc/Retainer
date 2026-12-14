import { z } from 'zod';

export const automationFilter = z.enum(['all', 'attention', 'active', 'completed']);
export type AutomationFilter = z.infer<typeof automationFilter>;

export const automationListInput = z.strictObject({
  filter: automationFilter.default('all'),
  q: z.string().trim().max(160).optional(),
  limit: z.number().int().min(1).max(100).default(30),
  cursor: z.string().min(1).max(512).optional(),
});

const automationRef = z.object({
  kind: z.enum(['job', 'plan', 'voice_agent', 'question']),
  id: z.uuid(),
});
export type AutomationRef = z.infer<typeof automationRef>;

const attention = z.enum([
  'question',
  'stuck',
  'external_action',
  'blocked_trigger',
  'failure_pause',
  'review',
  'voice_blocked',
  'voice_review',
  'missed_start',
  'follow_up',
]);
const callFollowUp = z.object({
  planId: z.uuid(),
  name: z.string().nullable(),
  goal: z.string().nullable(),
  line: z.string().nullable(),
  member: z.string().nullable(),
  accounts: z.array(z.string()),
  state: z.enum(['active', 'paused', 'blocked', 'disabled']),
  lastJobOutcome: z.string().nullable(),
  attention: z.array(attention),
});
export type CallFollowUp = z.infer<typeof callFollowUp>;

const automationItem = z.object({
  ref: automationRef,
  name: z.string().nullable(),
  description: z.string().nullable(),
  recordLabel: z.string().nullable(),
  start: z.object({
    kind: z.enum([
      'once',
      'manual',
      'record_action',
      'schedule',
      'record_change',
      'record_event',
      'inbound_call',
      'incoming',
      'voice',
      'review',
    ]),
    label: z.string().optional(),
    operation: z.enum(['create', 'update']).optional(),
    at: z.iso.datetime({ offset: true }).optional(),
    timeZone: z.string().optional(),
    missed: z.literal(true).optional(),
  }),
  state: z.enum([
    'active',
    'archived',
    'awaiting_publication',
    'done',
    'draft',
    'expired',
    'needs_you',
    'queued',
    'paused',
    'ready',
    'running',
    'scheduled',
    'stopped',
    'stuck',
    'waiting',
  ]),
  attention: z.array(attention),
  exceptions: z.array(
    z.object({
      ref: automationRef,
      recordLabel: z.string().nullable(),
      attention: z.array(attention),
    }),
  ),
  followUps: z.array(callFollowUp).optional(),
  counts: z.object({ active: z.int().nonnegative(), attention: z.int().nonnegative() }).optional(),
});
export type AutomationItem = z.infer<typeof automationItem>;

export const automationPage = z.object({
  items: z.array(automationItem),
  nextCursor: z.string().nullable(),
  unavailable: z.array(z.enum(['jobs', 'calling', 'chat'])),
});
export type AutomationPage = z.infer<typeof automationPage>;
