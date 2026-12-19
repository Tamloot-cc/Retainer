import type { VoicePublicationReview } from '@retainer/sdk';
import type { VoiceAgentDefinition } from '@retainer/shared';
import { Link } from '@tanstack/react-router';
import type { ReactNode } from 'react';
import { Button, Notice } from '../../ui/index.js';
import { Decide, DecisionCard, type DecisionRow, linkClass } from '../jobs/decision.js';
import { Clamped } from '../jobs/how.js';
import { count } from '../jobs/plain.js';
import { voiceBlockerText } from './preview.js';
import { actionSentences, callLengthText } from './words.js';

export type VoiceDecisionAction = 'allow' | 'decline' | 'request' | 'publish';

export function VoiceDecisionButtons({
  review,
  edit,
  others,
  busy,
  onAction,
  reviewing = false,
}: {
  review?: VoicePublicationReview;
  edit: boolean;
  others: string;
  busy: boolean;
  onAction: (action: VoiceDecisionAction) => void;
  /** The decision page is already the destination of Review. */
  reviewing?: boolean;
}) {
  if (!review) return null;
  const { actions } = review;
  if (actions.review.ok && review.requestId && !reviewing)
    return (
      <Link
        className={linkClass}
        to="/automations/decide/$requestId"
        params={{ requestId: review.requestId }}
      >
        Review
      </Link>
    );
  if (actions.allow.ok || actions.decline.ok)
    return (
      <>
        {actions.allow.ok && (
          <Decide disabled={busy} onClick={() => onAction('allow')}>
            Allow
          </Decide>
        )}
        {actions.decline.ok && (
          <Button touch disabled={busy} onClick={() => onAction('decline')}>
            Decline
          </Button>
        )}
      </>
    );
  if (actions.request.ok)
    return (
      <Decide disabled={busy} onClick={() => onAction('request')}>
        Ask {others} for access
      </Decide>
    );
  if (actions.publish.ok)
    return (
      <Decide disabled={busy} onClick={() => onAction('publish')}>
        {edit ? 'Apply changes' : 'Turn on'}
      </Decide>
    );
  return null;
}

/** A phone agent waiting to be turned on, changed, or let use an account. */
export function VoiceDecisionCard({
  definition,
  review,
  edit,
  access,
  others,
  uses,
  error,
  primary,
  secondary,
  details,
  children,
  afterCallRows = [],
}: {
  definition: VoiceAgentDefinition;
  review: VoicePublicationReview | undefined;
  /** It changes a phone agent that is already on. */
  edit: boolean;
  access: 'own' | 'ask' | 'waiting' | null;
  /** The other account owners it needs, by name. */
  others: string;
  uses?: string | undefined;
  error: Error | null;
  primary: ReactNode;
  secondary?: ReactNode;
  details: ReactNode;
  children?: ReactNode;
  afterCallRows?: readonly DecisionRow[];
}) {
  const { name, actions, voice, instructions } = definition;
  const lines = review?.lines ?? [];
  const title =
    access === 'own'
      ? `Let ${name} use your account?`
      : access === 'waiting'
        ? `Waiting for ${others}`
        : edit
          ? `Apply changes to ${name}?`
          : `Turn on ${name}?`;
  return (
    <DecisionCard
      eyebrow="Phone agent"
      title={title}
      text={
        access === 'ask' ? (
          `It uses accounts of ${others}, who must allow it first.`
        ) : access === 'waiting' ? (
          `${others} must allow it to use their account.`
        ) : (
          <Clamped text={instructions} />
        )
      }
      rows={[
        ...(lines.length
          ? [{ label: 'Answers', value: <bdi dir="ltr">{lines.join(', ')}</bdi> }]
          : []),
        { label: 'Says first', value: <bdi>{voice.greeting}</bdi> },
        ...(actions.length ? [{ label: 'Can do', value: actionSentences(actions).join(' ') }] : []),
        ...(uses ? [{ label: 'Uses', value: uses }] : []),
        { label: 'Each call', value: callLengthText(voice.maxSeconds) },
        ...afterCallRows,
        ...(edit && review && (review.followUps || review.outbound)
          ? [
              {
                label: 'Also affects',
                value: [
                  review.followUps ? count(review.followUps, 'after-call automation') : null,
                  review.outbound
                    ? `${count(review.outbound, 'automation')} that call${review.outbound === 1 ? 's' : ''} people`
                    : null,
                ]
                  .filter(Boolean)
                  .join(', '),
              },
            ]
          : []),
      ]}
      actions={
        <>
          {primary}
          {secondary}
          {details}
        </>
      }
    >
      {children}
      {review?.blocker ? <Notice error>{voiceBlockerText(review.blocker)}</Notice> : null}
      {review?.declinedOwners.length ? (
        <Notice>{review.declinedOwners.join(', ')} declined access.</Notice>
      ) : null}
      {error ? <Notice error>{error.message}</Notice> : null}
    </DecisionCard>
  );
}
