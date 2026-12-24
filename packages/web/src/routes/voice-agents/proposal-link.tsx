import { Trans, useLingui } from '@lingui/react/macro';
import type { VoiceAgentDetail } from '@retainer/sdk';
import { Link } from '@tanstack/react-router';
import { decisionLink } from '../automations/decision-link.js';
import { buttonLinkClass, Strip } from '../jobs/decision.js';

/** A change waiting for an agent that already answers, one line until it is opened. */
export function ProposalLink({
  id,
  proposal,
}: {
  id: string;
  proposal: VoiceAgentDetail['proposals'][number];
}) {
  const { t } = useLingui();
  return (
    <Strip
      title={t`Changes to approve`}
      text={
        proposal.review?.actions.review.ok
          ? t`They change how it answers from the next call.`
          : t`They change how it answers from the next call. Check and test them first.`
      }
    >
      <Link
        className={buttonLinkClass}
        {...decisionLink(
          proposal.review?.actions.review.ok ? proposal.review.requestId : undefined,
          {
            id,
            kind: 'voice',
            proposal: proposal.id,
          },
        )}
      >
        <Trans>Review changes</Trans>
      </Link>
    </Strip>
  );
}
