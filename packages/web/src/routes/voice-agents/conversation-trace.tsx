import type { CustomerConversationDetail, FieldView } from '@retainer/shared';
import { validateFieldValue } from '@retainer/shared';
import { useQuery } from '@tanstack/react-query';
import { ArrowRightLeft, BookOpen, CircleAlert, Hourglass, ListTree, Wrench } from 'lucide-react';
import { Fragment, type ReactNode } from 'react';
import { api, useWorkspace } from '../../api/client.js';
import { isTransientReadError, readWithStaleData } from '../../api/read-errors.js';
import { fields as fieldTypes } from '../../fields/index.js';
import { Badge, EntryDay, JsonBlock, Loading, Muted, type Tone } from '../../ui/index.js';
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
    <TraceCollapsible>
      <TraceCollapsibleTrigger className="pointer-coarse:min-h-11">
        <TraceLine>
          <TraceIcon>
            <ListTree />
          </TraceIcon>
          <TraceTitle>What the agent did</TraceTitle>
        </TraceLine>
      </TraceCollapsibleTrigger>
      <TraceCollapsibleContent>
        <LoadedTrace id={id} transcriptShown={transcriptShown} />
      </TraceCollapsibleContent>
    </TraceCollapsible>
  );
}

function LoadedTrace({ id, transcriptShown }: { id: string; transcriptShown: boolean }) {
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
          title={data ? 'Couldn’t refresh what the agent did' : 'Couldn’t load what the agent did'}
          stale={data ? 'Showing what was last loaded.' : undefined}
          retry={() => void query.refetch()}
          retrying={query.isFetching}
        />
      ) : null}
      {data ? (
        <Timeline conversation={data} transcriptShown={transcriptShown} />
      ) : query.isPending ? (
        <Loading>Loading what the agent did…</Loading>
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
  const { channel, trace, summary, eventId, endedAt } = conversation;
  const call = channel === 'voice';
  const start = conversation.startedAt ?? conversation.createdAt;
  const steps = conversationSteps(conversation);
  let day = new Date(start).toDateString();
  return (
    <>
      {/* An event shows its own summary. */}
      {!eventId && summary ? (
        <p
          dir="auto"
          className="w-fit max-w-full whitespace-pre-wrap text-foreground wrap-anywhere"
        >
          {summary}
        </p>
      ) : null}
      <Brief conversation={conversation} />
      {steps.length ? (
        <ol aria-label="What happened, in order" className="flex flex-col gap-2">
          {steps.map((step) => {
            const date = new Date(step.at);
            const newDay = !call && date.toDateString() !== day;
            day = date.toDateString();
            return (
              <Fragment key={step.key}>
                {newDay ? (
                  <li>
                    <EntryDay>
                      {date.toLocaleDateString(undefined, { dateStyle: 'medium' })}
                    </EntryDay>
                  </li>
                ) : null}
                <li className="flex min-w-0 gap-2">
                  <time
                    dateTime={step.at}
                    title={date.toLocaleString()}
                    className={`${call ? 'w-10' : 'w-16'} shrink-0 text-xs leading-5 tabular-nums`}
                  >
                    {call
                      ? clock(date.getTime() - Date.parse(start))
                      : date.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })}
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
            ? 'No words or actions were kept for this conversation.'
            : 'Nothing to show yet. A call shows here once it ends.'}
        </Muted>
      )}
      {call && !trace && endedAt && steps.length > 0 ? (
        <Muted small>Hand-offs and reply times were not kept for this call.</Muted>
      ) : null}
    </>
  );
}

function Step({ step, oneRow }: { step: ConversationStep; oneRow: boolean }) {
  switch (step.type) {
    case 'said':
      return (
        <div className="flex min-w-0 flex-col sm:flex-row sm:gap-2">
          <span className="w-16 shrink-0">{step.role === 'agent' ? 'Agent' : 'Customer'}</span>
          <p
            dir="auto"
            className={`w-fit min-w-0 max-w-full text-foreground ${oneRow ? 'truncate' : 'whitespace-pre-wrap wrap-anywhere'}`}
          >
            {step.text}
          </p>
        </div>
      );
    case 'wait':
      return (
        <TraceLine className="text-warning">
          <TraceIcon>
            <Hourglass />
          </TraceIcon>
          <TraceTitle>{secondsText(step.ms)} wait for a reply</TraceTitle>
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

function HandoffStep({ step: { state, text, ms, ran } }: { step: StepOf<'handoff'> }) {
  // Work that came to nothing stands out from a hand-off that ran something.
  const plain = state === 'completed' && ran;
  const title = plain
    ? 'Handed off to the backend'
    : state === 'failed'
      ? 'The hand-off failed'
      : state === 'open'
        ? 'Handed off, but the call ended first'
        : 'Handed off, no action ran';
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
        <Part title="What came back">
          <p dir="auto" className="w-fit max-w-full whitespace-pre-wrap wrap-anywhere">
            {text}
          </p>
        </Part>
      ) : null}
    </Opens>
  );
}

const OUTCOMES: Record<NonNullable<StepOf<'action'>['outcome']>, { label: string; tone: Tone }> = {
  done: { label: 'Done', tone: 'success' },
  pending_review: { label: 'Awaiting review', tone: 'pending' },
  refused: { label: 'Refused', tone: 'error' },
  unknown: { label: 'Outcome unknown', tone: 'pending' },
};

function ActionStep({ step }: { step: StepOf<'action'> }) {
  const { name, outcome, reason, input, output, ms, afterCall } = step;
  const { label, tone } = outcome
    ? OUTCOMES[outcome]
    : { label: 'No result came back', tone: 'pending' as const };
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
          <Badge tone={tone}>{label}</Badge>
          {afterCall ? <Badge tone="pending">After the call</Badge> : null}
          {ms === undefined ? null : <TraceDescription>{secondsText(ms)}</TraceDescription>}
        </TraceLine>
      }
    >
      {afterCall || reason || sent || returned ? (
        <>
          {afterCall ? (
            <p>
              The agent promised this on the call but did not save it, so it was{' '}
              {outcome === 'done' ? 'saved' : 'tried'} after the call ended.
            </p>
          ) : null}
          {reason ? (
            <p dir="auto" className="w-fit max-w-full wrap-anywhere">
              {reason}
            </p>
          ) : null}
          {sent ? (
            <Part title="Sent">
              <Values values={input} />
            </Part>
          ) : null}
          {returned ? (
            <Part title="Result">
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
  if (value === null || value === '') return <Muted>None</Muted>;
  const kept = field && fieldValue(field, value);
  if (field && kept !== undefined) {
    if (field.type === 'relation')
      return [kept].flat().map((id) => <CandidateRecord key={String(id)} id={String(id)} />);
    const { Display } = fieldTypes[field.type];
    return <Display field={field} value={kept} />;
  }
  if (typeof value === 'boolean') return value ? 'Yes' : 'No';
  if (typeof value === 'object') return <JsonBlock label="Value" value={value} />;
  return (
    <p dir="auto" className="w-fit max-w-full whitespace-pre-wrap">
      {String(value)}
    </p>
  );
}

/** What the agent was given before it spoke, closed until asked for. */
function Brief({
  conversation: { brief, channel, goal },
}: {
  conversation: CustomerConversationDetail;
}) {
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
            <TraceTitle className={WRAP}>What it knew {when}</TraceTitle>
          </TraceLine>
        }
      >
        {goal ? (
          <Part title="Why it called">
            <p dir="auto" className="w-fit max-w-full whitespace-pre-wrap wrap-anywhere">
              {goal}
            </p>
          </Part>
        ) : null}
        {missing ? <Muted small>{missing}</Muted> : null}
        {records.map(({ handle, type, created, linkedTo, fields }) => (
          <Part
            key={handle}
            title={
              <>
                <bdi>{type ? objectLabel(schema, type) : 'Record'}</bdi>{' '}
                <Muted small>
                  {handle}
                  {linkedTo.length ? ` · linked to ${linkedTo.join(', ')}` : ''}
                  {created ? ' · created in this conversation' : ''}
                </Muted>
              </>
            }
          >
            {Object.keys(fields).length ? (
              <Values values={fields} fields={type ? objectByName(schema, type)?.fields : []} />
            ) : (
              <Muted small>It was given no details of this record.</Muted>
            )}
          </Part>
        ))}
        {past.length ? (
          <Part title="Past conversations">
            <ul className="flex flex-col gap-2">
              {past.map(({ date, summary }, index) => (
                // biome-ignore lint/suspicious/noArrayIndexKey: a kept brief never changes; two can share a time.
                <li key={index}>
                  <Muted small>
                    <bdi>{date}</bdi>
                  </Muted>
                  <p dir="auto" className="w-fit max-w-full wrap-anywhere">
                    {summary}
                  </p>
                </li>
              ))}
            </ul>
          </Part>
        ) : null}
        {other.length ? (
          <Part title="Other">
            <JsonBlock label="Other" value={other} />
          </Part>
        ) : null}
      </Opens>
    </Trace>
  );
}
