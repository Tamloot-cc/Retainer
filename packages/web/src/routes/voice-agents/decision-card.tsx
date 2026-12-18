import type { VoicePublicationReview } from '@retainer/sdk';
import type { VoiceAgentDefinition } from '@retainer/shared';
import type { ReactNode } from 'react';
import { Notice } from '../../ui/index.js';
import { DecisionCard } from '../jobs/decision.js';
import { Clamped } from '../jobs/how.js';
import { count } from '../jobs/plain.js';
import { actionSentences, callLengthText } from './words.js';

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
      {review?.blocker ? <Notice error>{review.blocker}</Notice> : null}
      {review?.declinedOwners.length ? (
        <Notice>{review.declinedOwners.join(', ')} declined access.</Notice>
      ) : null}
      {error ? <Notice error>{error.message}</Notice> : null}
    </DecisionCard>
  );
}
