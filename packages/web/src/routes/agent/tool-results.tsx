import { Trans } from '@lingui/react/macro';
import type { FeatureBuildKind } from '@retainer/sdk';
import { Link, useParams } from '@tanstack/react-router';
import { FileText } from 'lucide-react';
import { lazy, Suspense } from 'react';
import { Button, Notice } from '../../ui/index.js';
import { type ChatMessage, isToolPart, toolName } from './model.js';

const BuildPreview = lazy(() =>
  import('../builds/preview.js').then((module) => ({ default: module.BuildPreview })),
);

type BuildResult = {
  type: 'build';
  draftId: string;
  feature: FeatureBuildKind;
  title: string;
};

export type ToolCard = BuildResult | { type: 'page'; draftId: string; title: string };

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
    if (name === 'save_page') {
      const { id, title } = (part.output ?? {}) as { id?: unknown; title?: unknown };
      return typeof id === 'string' && typeof title === 'string'
        ? [{ type: 'page', draftId: id, title }]
        : [];
    }
    if (name !== 'prepare_build') return [];
    const output = part.output as (Partial<BuildResult> & { ok?: boolean }) | null | undefined;
    if (
      output?.ok !== true ||
      typeof output.draftId !== 'string' ||
      typeof output.title !== 'string' ||
      !['dashboard', 'view'].includes(output.feature ?? '')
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
      ) : card.draftId === beside ? null : (
        <Button asChild touch className="max-w-full self-start">
          <Link to="/pages/$id/view" params={{ id: card.draftId }}>
            <FileText size={14} aria-hidden />
            <bdi className="truncate">{card.title}</bdi>
          </Link>
        </Button>
      )}
    </Suspense>
  ));
}
