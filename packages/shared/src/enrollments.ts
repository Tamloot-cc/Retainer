import { z } from 'zod';
import type { Actor } from './actor.js';

export const enrollmentStatuses = [
  'active',
  'asking',
  'stuck',
  'finished',
  'stopped',
  'expired',
] as const;
export type EnrollmentStatus = (typeof enrollmentStatuses)[number];
export const liveEnrollmentStatuses = ['active', 'asking', 'stuck'] as const;
/** The live statuses that still wake; a `stuck` enrollment waits for a person. */
export const wakeableEnrollmentStatuses = ['active', 'asking'] as const;
export const isLiveEnrollment = (status: EnrollmentStatus) =>
  (liveEnrollmentStatuses as readonly EnrollmentStatus[]).includes(status);
export const isWakeableEnrollment = (status: EnrollmentStatus) =>
  (wakeableEnrollmentStatuses as readonly EnrollmentStatus[]).includes(status);

export const enrollmentLimitsSchema = z.strictObject({
  runs: z.number().int().min(1).max(200).default(50),
  days: z.number().int().min(1).max(365).default(30),
  tools: z
    .record(
      z.string().regex(/^[a-z][a-z0-9_]{0,99}$/),
      z.strictObject({
        max: z.number().int().nonnegative().optional(),
        gapHours: z.number().nonnegative().optional(),
      }),
    )
    .default({}),
});
export type EnrollmentLimits = z.infer<typeof enrollmentLimitsSchema>;

export const enrollmentInputSchema = z.record(z.string(), z.json());
export type EnrollmentInput = z.infer<typeof enrollmentInputSchema>;
export type EnrollmentAnswer = {
  question: string;
  text: string;
  option: string | null;
  by: string;
};
export type EnrollmentTrigger =
  | { kind: 'enrollment'; reason: 'start' | 'timer' }
  | { kind: 'enrollment'; reason: 'event'; event: string }
  | { kind: 'enrollment'; reason: 'answer'; answer: EnrollmentAnswer };
export type WakeReason = EnrollmentTrigger['reason'];
export type EnrollmentLogLine = {
  at: string;
  reason: WakeReason;
  note: string | null;
  ended: 'wake' | 'ask' | 'finish' | 'none';
};
export type EnrollmentSnapshot = {
  id: string;
  startedAt: string;
  input: EnrollmentInput;
  state: z.infer<ReturnType<typeof z.json>>;
  log: EnrollmentLogLine[];
  question: { text: string; askedAt: string } | null;
};

export const enrollmentStartSchema = z.strictObject({
  recordIds: z.array(z.uuid()).min(1).max(20),
  input: enrollmentInputSchema,
});
export const reviewAnswerOptionSchema = z.string().trim().min(1).max(500);
export const enrollmentAnswerSchema = z
  .strictObject({
    text: z.string().trim().max(2000).default(''),
    option: reviewAnswerOptionSchema.optional(),
  })
  .refine(({ text, option }) => !!(text || option), 'enter an answer or choose an option');

export type PreparedEnrollment = {
  actionId: string;
  expiresAt: string;
  routineId: string;
  versionId: string;
  versionNumber: number;
  name: string;
  summary: string;
  records: { id: string; label: string | null }[];
  input: EnrollmentInput;
  inputFields: { key: string; description?: string }[];
  limits: EnrollmentLimits;
  tools: { name: string; effect: 'read' | 'write' | 'send'; connection: 'member' | 'workspace' }[];
};

export type EnrollmentView = {
  id: string;
  routineId: string;
  routineName: string;
  record: { id: string; label: string | null };
  status: EnrollmentStatus;
  nextWake: { at: string; reason: WakeReason; detail?: string } | null;
  expiresAt: string;
  startedAt: string;
  startedBy: Actor;
  runCount: number;
  lastLog: EnrollmentLogLine | null;
  outcome: string | null;
  code: string | null;
};
export type EnrollmentDetail = EnrollmentView & {
  input: EnrollmentInput;
  state: EnrollmentSnapshot['state'];
  limits: EnrollmentLimits;
  log: (EnrollmentLogLine & { nextWakeAt: string | null; runId: string | null })[];
};
