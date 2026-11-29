import type { FeatureBuildKind, PreparedRoutineRun } from '@retainer/sdk';
import { lazy, Suspense } from 'react';
import { Notice } from '../../ui/index.js';
import { type ChatMessage, isToolPart, toolName } from './model.js';

const BuildPreview = lazy(() =>
  import('../builds/preview.js').then((module) => ({ default: module.BuildPreview })),
);
const ManualRunCard = lazy(() =>
  import('../routines/manual-run-card.js').then((module) => ({ default: module.ManualRunCard })),
);

type BuildResult = {
  type: 'build';
  draftId: string;
  feature: FeatureBuildKind;
  title: string;
};

export type ToolCard = BuildResult | { type: 'run'; action: PreparedRoutineRun };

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

export function toolCards(message: ChatMessage): ToolCard[] {
  return message.parts.flatMap((part): ToolCard[] => {
    if (!isToolPart(part) || part.state !== 'output-available') return [];
    const name = toolName(part);
    if (name === 'prepare_routine_run')
      return reviewedRun(part.output) ? [{ type: 'run', action: part.output }] : [];
    if (name !== 'prepare_build') return [];
    const output = part.output as (Partial<BuildResult> & { ok?: boolean }) | null | undefined;
    if (
      output?.ok !== true ||
      typeof output.draftId !== 'string' ||
      typeof output.title !== 'string' ||
      !['dashboard', 'view', 'routine'].includes(output.feature ?? '')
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
      key={card.type === 'build' ? card.draftId : card.action.actionId}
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
      ) : !answering ? (
        <ManualRunCard action={card.action} />
      ) : null}
    </Suspense>
  ));
}
