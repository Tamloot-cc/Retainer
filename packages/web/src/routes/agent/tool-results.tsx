import type { FeatureBuildKind } from '@retainer/sdk';
import { lazy, Suspense } from 'react';
import { Notice } from '../../ui/index.js';
import { type ChatMessage, isToolPart, toolName } from './model.js';

const BuildPreview = lazy(() =>
  import('../builds/preview.js').then((module) => ({ default: module.BuildPreview })),
);

export type BuildResult = {
  type: 'build';
  draftId: string;
  feature: FeatureBuildKind;
  title: string;
};

export function toolCards(message: ChatMessage): BuildResult[] {
  return message.parts.flatMap((part) => {
    if (
      !isToolPart(part) ||
      part.state !== 'output-available' ||
      toolName(part) !== 'prepare_build'
    )
      return [];
    const output = part.output as (Partial<BuildResult> & { ok?: boolean }) | null | undefined;
    if (
      output?.ok !== true ||
      !output.draftId ||
      !output.title ||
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
}: {
  cards: BuildResult[];
  chatId: string;
  latest: Partial<Record<FeatureBuildKind, string>>;
}) {
  return cards.map((card) => (
    <Suspense key={card.draftId} fallback={<Notice>Loading preview…</Notice>}>
      <BuildPreview
        draftId={card.draftId}
        title={card.title}
        chatId={chatId}
        historical={latest[card.feature] !== card.draftId}
      />
    </Suspense>
  ));
}
