import type { MessageDescriptor } from '@lingui/core';
import { msg } from '@lingui/core/macro';
import { Trans, useLingui } from '@lingui/react/macro';
import type { CustomerConversationDetail, FieldView } from '@retainer/shared';
import { validateFieldValue } from '@retainer/shared';
import { useQuery } from '@tanstack/react-query';
import {
  ArrowRightLeft,
  BookOpen,
  CircleAlert,
  Hourglass,
  ListTree,
  MessageSquareOff,
  Wrench,
} from 'lucide-react';
import { Fragment, type ReactNode } from 'react';
import { api, useWorkspace } from '../../api/client.js';
import { isTransientReadError, readWithStaleData } from '../../api/read-errors.js';
import { fields as fieldTypes } from '../../fields/index.js';
import { useUiFormat } from '../../locales/format.js';
import { Badge, type BadgeTone, EntryDay, JsonBlock, Loading, Muted } from '../../ui/index.js';
import {
  Trace,
  TraceCollapsible,
  TraceCollapsibleContent,
  TraceCollapsibleTrigger,
  TraceDescription,
  TraceIcon,
  TraceLine,
  TraceTitle,
} from '../../ui/trace.js';
import { ReviewFields } from '../agent/automation.js';
import { clock } from '../recordings/parts.js';
import { CandidateRecord } from '../records/record-actions.js';
import { objectByName, objectLabel, QueryError } from '../state.js';
import { clockTime } from '../views/views-state.js';
import {
  type ConversationStep,
  conversationSteps,
  plainName,
  readBrief,
  secondsText,
} from './conversation-steps.js';

type StepOf<T extends ConversationStep['type']> = Extract<ConversationStep, { type: T }>;

/**
 * What a voice agent knew, said and did in one conversation (voice agents
 * spec §10.1). It starts closed and loads when opened.
 */
export function ConversationTrace({
  id,
  transcriptShown = false,
}: {
  id: string;
  /** The page already shows the full text, so each line here is cut to one row. */
  transcriptShown?: boolean;
}) {
  return (
    <Opens
      line={
        <TraceLine>
          <TraceIcon>
            <ListTree />
          </TraceIcon>
          <TraceTitle>
            <Trans>What the agent did</Trans>
          </TraceTitle>
        </TraceLine>
      }
    >
      <LoadedTrace id={id} transcriptShown={transcriptShown} />
    </Opens>
  );
}

/** The trace itself, loaded at once, for a page with its own way to open it. */
export function LoadedTrace({
  id,
  transcriptShown = false,
}: {
  id: string;
  transcriptShown?: boolean;
}) {
  const { t } = useLingui();
  const { session } = useWorkspace();
  const query = useQuery({
    queryKey: [session.workspace.id, 'voice-agents', 'conversation', id],
    queryFn: (context) =>
      readWithStaleData(context, () => api.customerConversation(id, context.signal)),
  });
  const data = !query.error || isTransientReadError(query.error) ? query.data : undefined;
  return (
    <div className="flex flex-col gap-3 text-sm">
      {query.error ? (
        <QueryError
          error={query.error}
          title={
            data ? t`Couldn’t refresh what the agent did` : t`Couldn’t load what the agent did`
          }
          stale={data ? t`Showing what was last loaded.` : undefined}
          retry={() => void query.refetch()}
          retrying={query.isFetching}
        />
      ) : null}
      {data ? (
        <Timeline conversation={data} transcriptShown={transcriptShown} />
      ) : query.isPending ? (
        <Loading>
          <Trans>Loading what the agent did…</Trans>
        </Loading>
      ) : null}
    </div>
  );
}

function Timeline({
  conversation,
  transcriptShown,
}: {
  conversation: CustomerConversationDetail;
  transcriptShown: boolean;
}) {
  const { t } = useLingui();
  const format = useUiFormat();
  const { channel, trace, summary, eventId, endedAt } = conversation;
  const call = channel === 'voice';
  const start = conversation.startedAt ?? conversation.createdAt;
  const steps = conversationSteps(conversation);
  let day = new Date(start).toDateString();
  return (
    <>
      {/* An event shows its own summary. */}
      {!eventId && summary ? <Text className="text-foreground">{summary}</Text> : null}
      <Brief conversation={conversation} />
      {steps.length ? (
        <ol aria-label={t`What happened, in order`} className="flex flex-col gap-2">
          {steps.map((step) => {
            const date = new Date(step.at);
            const newDay = !call && date.toDateString() !== day;
            day = date.toDateString();
            return (
              <Fragment key={step.key}>
                {newDay ? (
                  <li>
                    <EntryDay>{format.date(date, { dateStyle: 'medium' })}</EntryDay>
                  </li>
                ) : null}
                <li className="flex min-w-0 gap-2">
                  <time
                    dateTime={step.at}
                    title={format.timestamp(date)}
                    className={`${call ? 'w-10' : 'w-16'} shrink-0 text-xs leading-5 tabular-nums`}
                  >
                    {call ? clock(date.getTime() - Date.parse(start)) : clockTime(date)}
                  </time>
                  <div className="min-w-0 flex-1">
                    <Step step={step} oneRow={transcriptShown} />
                  </div>
                </li>
              </Fragment>
            );
          })}
        </ol>
      ) : (
        <Muted small>
          {endedAt
            ? t`No words or actions were kept for this conversation.`
            : t`Nothing to show yet. A call shows here once it ends.`}
        </Muted>
      )}
      {call && !trace && endedAt && steps.length > 0 ? (
        <Muted small>
          <Trans>Hand-offs and reply times were not kept for this call.</Trans>
        </Muted>
      ) : null}
    </>
  );
}

function Step({ step, oneRow }: { step: ConversationStep; oneRow: boolean }) {
  const { t } = useLingui();
  switch (step.type) {
    case 'said':
      return (
        <div className="flex min-w-0 flex-col sm:flex-row sm:gap-2">
          <span className="w-16 shrink-0">{step.role === 'agent' ? t`Agent` : t`Customer`}</span>
          <p
            dir="auto"
            className={`w-fit min-w-0 max-w-full text-foreground ${oneRow ? 'truncate' : 'whitespace-pre-wrap wrap-anywhere'}`}
          >
            {step.text}
          </p>
        </div>
      );
    case 'no_answer':
      return (
        <Opens
          line={
            <TraceLine>
              <TraceIcon>
                <MessageSquareOff />
              </TraceIcon>
              <TraceTitle>
                <Trans>No answer needed</Trans>
              </TraceTitle>
            </TraceLine>
          }
        >
          {step.reason ? <Text>{step.reason}</Text> : null}
        </Opens>
      );
    case 'wait':
      return (
        <TraceLine className="text-warning">
          <TraceIcon>
            <Hourglass />
          </TraceIcon>
          <TraceTitle>
            <Trans>{secondsText(step.ms)} wait for a reply</Trans>
          </TraceTitle>
        </TraceLine>
      );
    case 'handoff':
      return <HandoffStep step={step} />;
    case 'action':
      return <ActionStep step={step} />;
  }
}

/** A line that opens when there is more to show. */
function Opens({ line, children }: { line: ReactNode; children: ReactNode }) {
  if (!children) return line;
  return (
    <TraceCollapsible>
      <TraceCollapsibleTrigger className="pointer-coarse:min-h-11">{line}</TraceCollapsibleTrigger>
      <TraceCollapsibleContent className="flex flex-col gap-3">{children}</TraceCollapsibleContent>
    </TraceCollapsible>
  );
}

const WRAP = 'whitespace-normal wrap-anywhere';

/** Text someone wrote or said, in its own direction and with its own line breaks. */
function Text({ className = '', children }: { className?: string; children: ReactNode }) {
  return (
    <p dir="auto" className={`w-fit max-w-full whitespace-pre-wrap wrap-anywhere ${className}`}>
      {children}
    </p>
  );
}

function HandoffStep({ step: { state, text, ms, ran } }: { step: StepOf<'handoff'> }) {
  const { t } = useLingui();
  // Work that came to nothing stands out from a hand-off that ran something.
  const plain = state === 'completed' && ran;
  const title = plain
    ? t`Handed off to the backend`
    : state === 'failed'
      ? t`The hand-off failed`
      : state === 'open'
        ? t`Handed off, but the call ended first`
        : t`Handed off, no action ran`;
  return (
    <Opens
      line={
        <TraceLine
          status={state === 'failed' ? 'error' : undefined}
          className={plain || state === 'failed' ? undefined : 'text-warning'}
        >
          <TraceIcon>{plain ? <ArrowRightLeft /> : <CircleAlert />}</TraceIcon>
          <TraceTitle className={WRAP}>{title}</TraceTitle>
          {ms === undefined ? null : <TraceDescription>{secondsText(ms)}</TraceDescription>}
        </TraceLine>
      }
    >
      {text.trim() ? (
        <Part title={t`What came back`}>
          <Text>{text}</Text>
        </Part>
      ) : null}
    </Opens>
  );
}

const OUTCOMES: Record<
  NonNullable<StepOf<'action'>['outcome']>,
  { label: MessageDescriptor; tone: BadgeTone }
> = {
  done: { label: msg`Done`, tone: 'quiet' },
  pending_review: { label: msg`Awaiting review`, tone: 'pending' },
  refused: { label: msg`Refused`, tone: 'error' },
  unknown: { label: msg`Outcome unknown`, tone: 'pending' },
};

function ActionStep({ step }: { step: StepOf<'action'> }) {
  const { t, i18n } = useLingui();
  const { name, outcome, reason, input, output, ms, afterCall } = step;
  const { label, tone } = outcome
    ? OUTCOMES[outcome]
    : { label: msg`No result came back`, tone: 'pending' as const };
  const sent = Object.keys(input).length > 0;
  const returned = Object.keys(output).length > 0;
  return (
    <Opens
      line={
        <TraceLine className="flex-wrap gap-y-1">
          <TraceIcon>
            <Wrench />
          </TraceIcon>
          <TraceTitle className={`${WRAP} font-medium text-foreground`}>
            {plainName(name)}
          </TraceTitle>
          <Badge tone={tone}>{i18n._(label)}</Badge>
          {afterCall ? (
            <Badge tone="pending">
              <Trans>After the call</Trans>
            </Badge>
          ) : null}
          {ms === undefined ? null : <TraceDescription>{secondsText(ms)}</TraceDescription>}
        </TraceLine>
      }
    >
      {afterCall || reason || sent || returned ? (
        <>
          {afterCall ? (
            <p>
              {outcome === 'done'
                ? t`The agent promised this on the call but did not save it, so it was saved after the call ended.`
                : t`The agent promised this on the call but did not save it, so it was tried after the call ended.`}
            </p>
          ) : null}
          {reason ? <Text>{reason}</Text> : null}
          {sent ? (
            <Part title={t`Sent`}>
              <Values values={input} />
            </Part>
          ) : null}
          {returned ? (
            <Part title={t`Result`}>
              <Values values={output} />
            </Part>
          ) : null}
        </>
      ) : null}
    </Opens>
  );
}

function Part({ title, children }: { title: ReactNode; children: ReactNode }) {
  return (
    <section className="flex min-w-0 flex-col gap-1.5">
      <h4 className="text-xs font-medium text-foreground">{title}</h4>
      {children}
    </section>
  );
}

/** Named values as a plain list. `fields` gives a record's values their own labels and display. */
function Values({ values, fields }: { values: Record<string, unknown>; fields?: FieldView[] }) {
  return (
    <ReviewFields>
      {Object.entries(values).map(([name, value]) => {
        const field = fields?.find((entry) => entry.name === name);
        return (
          <Fragment key={name}>
            <dt>
              <bdi>{field?.label ?? plainName(name)}</bdi>
            </dt>
            <dd className="text-foreground">
              <Value field={field} value={value} />
            </dd>
          </Fragment>
        );
      })}
    </ReviewFields>
  );
}

/** A kept value as its field shows it, or undefined when the field has changed since. */
function fieldValue(field: FieldView, value: unknown) {
  try {
    return validateFieldValue(field, value);
  } catch {
    return undefined;
  }
}

function Value({ field, value }: { field: FieldView | undefined; value: unknown }) {
  const { t } = useLingui();
  if (value === null || value === '')
    return (
      <Muted>
        <Trans>None</Trans>
      </Muted>
    );
  const kept = field && fieldValue(field, value);
  if (field && kept !== undefined) {
    if (field.type === 'relation')
      return [kept].flat().map((id) => <CandidateRecord key={String(id)} id={String(id)} />);
    // The agent only ever had members' names, so there is no ID to look a picture up by.
    if (field.type === 'member') return <Text>{[value].flat().join(', ')}</Text>;
    const { Display } = fieldTypes[field.type];
    return <Display field={field} value={kept} />;
  }
  if (typeof value === 'boolean') return value ? 'Yes' : 'No';
  if (typeof value === 'object') return <JsonBlock label={t`Value`} value={value} />;
  return <Text>{String(value)}</Text>;
}

/** What the agent was given before it spoke, closed until asked for. */
function Brief({
  conversation: { brief, channel, goal },
}: {
  conversation: CustomerConversationDetail;
}) {
  const { t } = useLingui();
  const { schema } = useWorkspace();
  const when = channel === 'voice' ? 'at the start' : 'before its last message';
  const { records, past, other } = readBrief(brief ?? []);
  const known = records.length + past.length + other.length > 0;
  const missing =
    brief === null
      ? `What the agent knew ${when} was not kept.`
      : known
        ? null
        : `The agent knew nothing about this customer ${when}.`;
  if (missing && !goal) return <Muted small>{missing}</Muted>;
  return (
    <Trace>
      <Opens
        line={
          <TraceLine>
            <TraceIcon>
              <BookOpen />
            </TraceIcon>
            <TraceTitle className={WRAP}>
              <Trans>What it knew {when}</Trans>
            </TraceTitle>
          </TraceLine>
        }
      >
        {goal ? (
          <Part title={t`Why it called`}>
            <Text>{goal}</Text>
          </Part>
        ) : null}
        {missing ? <Muted small>{missing}</Muted> : null}
        {records.map(({ handle, type, created, linkedTo, fields }) => (
          <Part
            key={handle}
            title={
              <>
                <bdi>
                  {type
                    ? objectLabel(schema, type)
                    : t({ message: 'Record', context: 'CRM entry' })}
                </bdi>{' '}
                <Muted small>
                  {handle}
                  {linkedTo.length ? t` · linked to ${linkedTo.join(', ')}` : ''}
                  {created ? t` · created in this conversation` : ''}
                </Muted>
              </>
            }
          >
            {Object.keys(fields).length ? (
              <Values values={fields} fields={type ? objectByName(schema, type)?.fields : []} />
            ) : (
              <Muted small>
                <Trans>It was given no details of this record.</Trans>
              </Muted>
            )}
          </Part>
        ))}
        {past.length ? (
          <Part title={t`Past conversations`}>
            <ul className="flex flex-col gap-2">
              {past.map(({ date, summary }, index) => (
                // biome-ignore lint/suspicious/noArrayIndexKey: a kept brief never changes; two can share a time.
                <li key={index}>
                  <Muted small>
                    <bdi>{date}</bdi>
                  </Muted>
                  <Text>{summary}</Text>
                </li>
              ))}
            </ul>
          </Part>
        ) : null}
        {other.length ? (
          <Part title={t`Other`}>
            <JsonBlock label={t`Other`} value={other} />
          </Part>
        ) : null}
      </Opens>
    </Trace>
  );
}
