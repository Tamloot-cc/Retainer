import { Trans } from '@lingui/react/macro';
import type { FeatureBuildKind } from '@retainer/sdk';
import {
  automationSetupSummary,
  type JobDraftCard,
  jobDraftCard,
  jobDraftReference,
  jobPrepareInput,
} from '@retainer/shared';
import { Link, useParams } from '@tanstack/react-router';
import { FileText } from 'lucide-react';
import { lazy, Suspense } from 'react';
import { Button, Notice } from '../../ui/index.js';
import { type ChatMessage, isToolPart, toolName } from './model.js';

const BuildPreview = lazy(() =>
  import('../builds/preview.js').then((module) => ({ default: module.BuildPreview })),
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

const AutomationSetup = lazy(() =>
  import('../automations/setup.js').then((module) => ({ default: module.AutomationSetup })),
);

type BuildResult = {
  type: 'build';
  draftId: string;
  feature: FeatureBuildKind;
  title: string;
};

export type ToolCard =
  | BuildResult
  | { type: 'automation'; draftId: string }
  | { type: 'page'; draftId: string; title: string }
  | { type: 'job'; draft: Extract<JobDraftCard, { kind: 'job_start' }>; draftId: string }
  | { type: 'job-draft'; draftId: string }
  | { type: 'job-bulk'; planId: string; draftId: string };

export function toolCards(message: ChatMessage): ToolCard[] {
  const cards = allCards(message);
  // An answer that saved one page several times links to it once.
  return cards.filter(
    (card, index) =>
      card.type !== 'page' ||
      !cards.slice(index + 1).some((later) => later.draftId === card.draftId),
  );
}

function allCards(message: ChatMessage): ToolCard[] {
  return message.parts.flatMap((part): ToolCard[] => {
    if (!isToolPart(part) || part.state !== 'output-available') return [];
    const name = toolName(part);
    if (
      name === 'prepare_automation' ||
      name === 'get_automation_status' ||
      name === 'request_automation_change'
    ) {
      const id = automationSetupSummary.shape.requestId.safeParse(
        (part.output as { requestId?: unknown } | null)?.requestId,
      );
      return id.success ? [{ type: 'automation', draftId: id.data }] : [];
    }
    if (name === 'save_page') {
      const { id, title } = (part.output ?? {}) as { id?: unknown; title?: unknown };
      return typeof id === 'string' && typeof title === 'string'
        ? [{ type: 'page', draftId: id, title }]
        : [];
    }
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
      if (!parsed.success || parsed.data.kind !== 'job_start') return [];
      const draft = parsed.data;
      return [
        {
          type: 'job',
          draft,
          draftId: draft.requestId,
        },
      ];
    }
    if (name !== 'prepare_build') return [];
    const output = part.output as (Partial<BuildResult> & { ok?: boolean }) | null | undefined;
    if (
      output?.ok !== true ||
      typeof output.draftId !== 'string' ||
      typeof output.title !== 'string' ||
      !['dashboard', 'view', 'voice_agent'].includes(output.feature ?? '')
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
  // Beside a page, the chat needs no link to it.
  const { id: beside } = useParams({ strict: false }) as { id?: string };
  return cards.map((card) => (
    <Suspense
      key={card.draftId}
      fallback={
        <Notice>
          <Trans>Loading preview…</Trans>
        </Notice>
      }
    >
      {card.type === 'build' ? (
        <BuildPreview
          draftId={card.draftId}
          feature={card.feature}
          title={card.title}
          chatId={chatId}
          historical={latest[card.feature] !== card.draftId}
        />
      ) : card.type === 'page' ? (
        card.draftId === beside ? null : (
          <Button asChild touch className="max-w-full self-start">
            <Link to="/pages/$id/view" params={{ id: card.draftId }}>
              <FileText size={14} aria-hidden />
              <bdi className="truncate">{card.title}</bdi>
            </Link>
          </Button>
        )
      ) : answering ? null : card.type === 'automation' ? (
        <AutomationSetup requestId={card.draftId} inline />
      ) : card.type === 'job' ? (
        <JobDraftReview draft={card.draft} />
      ) : card.type === 'job-draft' ? (
        <StoredJobDraftCard draftId={card.draftId} />
      ) : (
        <JobBulkReviewCard planId={card.planId} reviewId={card.draftId} />
      )}
    </Suspense>
  ));
}
