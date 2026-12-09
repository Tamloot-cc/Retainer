import type { FeatureBuildKind, PreparedRoutineRun } from '@retainer/sdk';
import {
  enrollmentInputSchema,
  enrollmentLimitsSchema,
  type JobDraftCard,
  jobDraftCard,
  jobDraftReference,
  jobPrepareInput,
  type PreparedEnrollment,
} from '@retainer/shared';
import { lazy, Suspense } from 'react';
import { Notice } from '../../ui/index.js';
import { type ChatMessage, isToolPart, toolName } from './model.js';

const BuildPreview = lazy(() =>
  import('../builds/preview.js').then((module) => ({ default: module.BuildPreview })),
);
const RoutineActionCard = lazy(() =>
  import('../routines/action-review.js').then((module) => ({ default: module.RoutineActionCard })),
);
const ManualRunCard = lazy(() =>
  import('../routines/manual-run-card.js').then((module) => ({ default: module.ManualRunCard })),
);

const EnrollmentStartCard = lazy(() =>
  import('../routines/enrollment-start-card.js').then((module) => ({
    default: module.EnrollmentStartCard,
  })),
);
const JobDraftReview = lazy(() =>
  import('../jobs/start-card.js').then((module) => ({ default: module.JobDraftReview })),
);
const StoredJobDraftCard = lazy(() =>
  import('../jobs/draft-review.js').then((module) => ({ default: module.StoredJobDraftCard })),
);
const JobBulkReviewCard = lazy(() =>
  import('../jobs/bulk-review.js').then((module) => ({ default: module.JobBulkReviewCard })),
);

type BuildResult = {
  type: 'build';
  draftId: string;
  feature: FeatureBuildKind;
  title: string;
};

export type ToolCard =
  | BuildResult
  | { type: 'job'; draft: JobDraftCard; draftId: string }
  | { type: 'job-draft'; draftId: string }
  | { type: 'job-bulk'; planId: string; draftId: string }
  | { type: 'run'; action: PreparedRoutineRun; stored?: boolean }
  | { type: 'enrollment'; action: PreparedEnrollment; stored?: boolean };

function reviewedRun(output: unknown): output is PreparedRoutineRun {
  const action = output as Partial<PreparedRoutineRun> | undefined;
  return (
    !!action &&
    typeof action.actionId === 'string' &&
    typeof action.routineId === 'string' &&
    typeof action.versionId === 'string' &&
    typeof action.versionNumber === 'number' &&
    typeof action.name === 'string' &&
    typeof action.summary === 'string' &&
    typeof action.expiresAt === 'string' &&
    Number.isFinite(Date.parse(action.expiresAt)) &&
    Array.isArray(action.records) &&
    action.records.length >= 1 &&
    action.records.length <= 50 &&
    action.records.every(
      (record) =>
        typeof record?.id === 'string' &&
        (record.label === null || typeof record.label === 'string'),
    )
  );
}

function reviewedEnrollment(output: unknown): output is PreparedEnrollment {
  if (!reviewedRun(output) || output.records.length > 20) return false;
  const action = output as Partial<PreparedEnrollment>;
  return (
    enrollmentInputSchema.safeParse(action.input).success &&
    enrollmentLimitsSchema.safeParse(action.limits).success &&
    Array.isArray(action.inputFields) &&
    action.inputFields.every(
      (field) =>
        typeof field?.key === 'string' &&
        (field.description === undefined || typeof field.description === 'string'),
    ) &&
    Array.isArray(action.tools) &&
    action.tools.every(
      (tool) =>
        typeof tool?.name === 'string' &&
        ['read', 'write', 'send'].includes(tool.effect) &&
        ['workspace', 'member'].includes(tool.connection),
    )
  );
}

export function toolCards(message: ChatMessage): ToolCard[] {
  return message.parts.flatMap((part): ToolCard[] => {
    if (!isToolPart(part) || part.state !== 'output-available') return [];
    const name = toolName(part);
    if (name === 'prepare_job_bulk_start') {
      const output = part.output as { planId?: unknown; reviewId?: unknown } | null;
      const uuid = jobPrepareInput.shape.expectedVersionId;
      const plan = uuid.safeParse(output?.planId);
      const review = uuid.safeParse(output?.reviewId);
      return plan.success && review.success
        ? [{ type: 'job-bulk', planId: plan.data, draftId: review.data }]
        : [];
    }
    if (name === 'prepare_job') {
      const reference = jobDraftReference.safeParse(part.output);
      if (reference.success) return [{ type: 'job-draft', draftId: reference.data.draftId }];
      const parsed = jobDraftCard.safeParse(part.output);
      if (!parsed.success) return [];
      const draft = parsed.data;
      return [
        {
          type: 'job',
          draft,
          draftId: draft.kind === 'job_start' ? draft.requestId : draft.versionId,
        },
      ];
    }
    const stored =
      typeof (part.output as { previewPath?: unknown } | null)?.previewPath === 'string';
    if (name === 'prepare_routine_run')
      return reviewedRun(part.output)
        ? [{ type: 'run', action: part.output, ...(stored ? { stored } : {}) }]
        : [];
    if (name === 'prepare_enrollment')
      return reviewedEnrollment(part.output)
        ? [{ type: 'enrollment', action: part.output, ...(stored ? { stored } : {}) }]
        : [];
    if (name !== 'prepare_build') return [];
    const output = part.output as (Partial<BuildResult> & { ok?: boolean }) | null | undefined;
    if (
      output?.ok !== true ||
      typeof output.draftId !== 'string' ||
      typeof output.title !== 'string' ||
      !['dashboard', 'view', 'routine', 'customer_agent'].includes(output.feature ?? '')
    )
      return [];
    return [
      {
        type: 'build',
        draftId: output.draftId,
        title: output.title,
        feature: output.feature as FeatureBuildKind,
      },
    ];
  });
}

export function ToolResultCards({
  cards,
  latest,
  chatId,
  answering,
}: {
  cards: ToolCard[];
  chatId: string;
  latest: Partial<Record<FeatureBuildKind, string>>;
  answering: boolean;
}) {
  return cards.map((card) => (
    <Suspense
      key={'draftId' in card ? card.draftId : card.action.actionId}
      fallback={<Notice>Loading preview…</Notice>}
    >
      {card.type === 'build' ? (
        <BuildPreview
          draftId={card.draftId}
          feature={card.feature}
          title={card.title}
          chatId={chatId}
          historical={latest[card.feature] !== card.draftId}
        />
      ) : answering ? null : card.type === 'job' ? (
        <JobDraftReview draft={card.draft} />
      ) : card.type === 'job-draft' ? (
        <StoredJobDraftCard draftId={card.draftId} />
      ) : card.type === 'job-bulk' ? (
        <JobBulkReviewCard planId={card.planId} reviewId={card.draftId} />
      ) : card.stored ? (
        <RoutineActionCard actionId={card.action.actionId} />
      ) : card.type === 'enrollment' ? (
        <EnrollmentStartCard action={card.action} />
      ) : (
        <ManualRunCard action={card.action} />
      )}
    </Suspense>
  ));
}
