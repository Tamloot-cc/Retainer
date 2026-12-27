import type { I18n } from '@lingui/core';
import { t as translate } from '@lingui/core/macro';
import { Trans, useLingui } from '@lingui/react/macro';
import type {
  CustomerDisclosure,
  CustomerPreviewReply,
  FeatureBuildProblem,
  VoicePublicationReview,
} from '@retainer/sdk';
import type { Blocker, VoiceAgentDefinition } from '@retainer/shared';
import { skipToken, useIsMutating, useMutation, useQuery } from '@tanstack/react-query';
import { MessageSquare, Phone, PhoneOff } from 'lucide-react';
import { useEffect, useId, useRef, useState } from 'react';
import { api, useWorkspace } from '../../api/client.js';
import { isTransientReadError, readWithStaleData } from '../../api/read-errors.js';
import { isolate } from '../../locales/format.js';
import { englishI18n } from '../../locales/i18n.js';
import { textDirection } from '../../ui/direction.js';
import { Button, Checkbox, Muted, Notice } from '../../ui/index.js';
import { SUBMIT_SHORTCUT, submitOnShortcut } from '../../ui/keyboard.js';
import { usePageShortcuts } from '../../ui/shortcut-page.js';
import { useDraft } from '../draft.js';
import { Clamped, Fact, Group } from '../jobs/how.js';
import { useAgentView } from '../view.js';
import { type BrowserCallState, browserCustomerCall, CALL_STATUS } from './audio.js';
import { actionSentences, callsText, languageText } from './words.js';

export const voiceAgentsKey = (workspace: string) => [workspace, 'voice-agents'] as const;

/** An agent with its versions. A passing read error keeps showing the last answer. */
export function useVoiceAgent(id: string | null) {
  const { session } = useWorkspace();
  const query = useQuery({
    queryKey: [...voiceAgentsKey(session.workspace.id), id],
    queryFn: id
      ? (context) => readWithStaleData(context, () => api.voiceAgent(id, context.signal))
      : skipToken,
  });
  return {
    query,
    data: !query.error || isTransientReadError(query.error) ? query.data : undefined,
  };
}

export function missingVoiceOwners(
  review: VoicePublicationReview | undefined,
  actor: { id: string },
) {
  return {
    otherOwners: review?.missingOwners.filter(({ id }) => id !== actor.id) ?? [],
    ownAccess: review?.missingOwners.some(({ id }) => id === actor.id),
  };
}

export function voiceBlockerText(blocker: Blocker, i18n: I18n = englishI18n()) {
  switch (blocker.code) {
    case 'account_owner_unavailable':
      return translate(i18n)`The calendar account owner must connect their account.`;
    case 'workspace_setup_required':
      return translate(i18n)`Finish setting up the workspace before publishing.`;
    case 'invalid_voice_agent':
      return translate(i18n)`The phone agent needs changes before it can be published.`;
    default:
      return translate(i18n)`The phone agent can’t be published yet.`;
  }
}

const fieldText = ({ object, label }: { object: string; label: string }) =>
  object ? `${object} · ${label}` : label;
function hearText(item: CustomerDisclosure['hear'][number], i18n: I18n) {
  switch (item.kind) {
    case 'field':
      return fieldText(item);
    case 'record_history':
      return item.linked
        ? translate(i18n)`Dates and summaries of recent events on matching and linked records`
        : translate(i18n)`Dates and summaries of recent events on matching records`;
    case 'family_history':
      return translate(
        i18n,
      )`The same for people linked to a matching record, such as their children, and the records linked to them`;
    case 'conversation_history':
      return translate(
        i18n,
      )`Dates and summaries of recent conversations with this agent from the same number`;
    case 'text_history':
      return translate(
        i18n,
      )`Up to 12 turns of a previous text conversation from the same number within 48 hours`;
    case 'conversations':
      return translate(i18n)`Dates, titles and summaries of the person’s own conversations`;
    case 'calendar_times':
      return item.memberName
        ? item.calendar
          ? translate(i18n)`${item.memberName}: Calendar and Retainer records`
          : translate(i18n)`${item.memberName}: Retainer records only`
        : translate(i18n)`Available calendar times`;
    case 'tool_output':
      return `${item.operation} · ${item.output}`;
  }
}

function changeText(item: CustomerDisclosure['change'][number], i18n: I18n) {
  switch (item.kind) {
    case 'create':
    case 'update': {
      const fields = item.fields
        .map(({ id, label }) => {
          const assigned = item.assigns?.find(({ fieldId }) => fieldId === id);
          const field = `${item.object} · ${label}`;
          return assigned ? `${field} (${assigned.members.map(isolate).join(', ')})` : field;
        })
        .join(', ');
      return item.kind === 'create'
        ? translate(i18n)`Adds ${fields}`
        : translate(i18n)`Updates ${fields}`;
    }
    case 'tool':
      switch (item.role) {
        case 'calendar_book':
          return translate(i18n)`Books calendar events`;
        case 'calendar_move':
          return translate(i18n)`Moves calendar events`;
        case 'calendar_cancel':
          return translate(i18n)`Cancels calendar events`;
        case 'email_send':
          return translate(i18n)`Sends email`;
        default:
          return item.label;
      }
    case 'remember':
      return translate(i18n)`Saves facts about ${item.object}`;
    case 'web_search':
      return translate(i18n)`Searches the web`;
    case 'page_link':
      return translate(i18n)`Makes personal links to the page ${item.name}`;
    case 'whatsapp_send':
      return translate(i18n)`Sends the WhatsApp template ${item.name}`;
    case 'whatsapp_confirmation':
      return translate(i18n)`Send WhatsApp booking confirmation · ${item.name}`;
  }
}

export function VoiceDefinition({
  definition,
  disclosure,
  warnings = [],
}: {
  definition: VoiceAgentDefinition;
  disclosure?: CustomerDisclosure;
  warnings?: FeatureBuildProblem[];
}) {
  const { t, i18n } = useLingui();
  const access =
    disclosure &&
    ([
      [t`Finds people by`, disclosure.match.map(fieldText)],
      [t`Can hear`, disclosure.hear.map((item) => hearText(item, i18n))],
      [t`Can change`, disclosure.change.map((item) => changeText(item, i18n))],
      [t`Uses accounts of`, disclosure.accounts],
    ] as const);
  return (
    <>
      <VoiceSays definition={definition} />
      {access && (
        <Group title={t`What a caller can reach`}>
          {access.map(([label, entries]) =>
            entries.length ? (
              <Fact key={label} label={label}>
                <ul className="flex flex-col gap-1">
                  {[...new Set(entries)].map((entry) => (
                    <li key={entry} className="wrap-anywhere">
                      <bdi>{entry}</bdi>
                    </li>
                  ))}
                </ul>
              </Fact>
            ) : null,
          )}
          {disclosure.calls && (
            <Fact label={t`Calls it places`}>
              <Trans>
                Automations can call people through this agent. Anyone who answers can reach the
                same.
              </Trans>
            </Fact>
          )}
        </Group>
      )}
      {warnings.length > 0 && (
        <details className="text-sm">
          <summary className="cursor-pointer font-medium pointer-coarse:min-h-11">
            <Trans>Suggestions ({warnings.length})</Trans>
          </summary>
          <ul className="space-y-1 pt-2 wrap-anywhere">
            {warnings.map(({ path, message }) => (
              <li key={path + message}>
                {path && (
                  <bdi>
                    <Trans>{path} ·</Trans>{' '}
                  </bdi>
                )}
                {message}
              </li>
            ))}
          </ul>
        </details>
      )}
    </>
  );
}

/** What an agent says and how, each in a plain row. */
export function VoiceSays({ definition }: { definition: VoiceAgentDefinition }) {
  const { t, i18n } = useLingui();
  const { voice, language, instructions, knowledge, text, actions } = definition;
  const optional = [
    [t`When it calls`, voice.outboundGreeting && `“${voice.outboundGreeting}”`],
    [t`Voice`, voice.voice],
    [t`Speaking style`, voice.style],
    [t`Writing style`, text.style],
  ] as const;
  return (
    <Group title={t`What it says`}>
      <Fact label={t`Greeting`}>
        <p dir="auto" className="wrap-anywhere">
          <Trans>“{voice.greeting}”</Trans>
        </p>
      </Fact>
      <Fact label={t`Instructions`}>
        <Clamped text={instructions} />
      </Fact>
      {knowledge ? (
        <Fact label={t`Knows`}>
          <Clamped text={knowledge} />
        </Fact>
      ) : null}
      <Fact label={t`Language`}>{languageText(language, i18n)}</Fact>
      {optional.map(([label, value]) =>
        value ? (
          <Fact key={label} label={label}>
            <p dir="auto" className="wrap-anywhere">
              {value}
            </p>
          </Fact>
        ) : null,
      )}
      {actions.length ? (
        <Fact label={t`Can do`}>
          <ul className="flex flex-col gap-1">
            {actionSentences(actions).map((sentence) => (
              <li key={sentence} dir="auto" className="wrap-anywhere">
                {sentence}
              </li>
            ))}
          </ul>
        </Fact>
      ) : null}
      <Fact label={t`Calls`}>{callsText(voice, i18n)}</Fact>
    </Group>
  );
}

/** One line of a typed test. For `no_answer`, the text says why the agent stayed silent. */
type PreviewTurn = {
  key: string;
  role: 'customer' | 'agent' | 'no_answer';
  text: string;
};

export function CustomerPreview({
  id,
  definition,
  proposalId,
}: {
  id: string;
  definition: VoiceAgentDefinition;
  proposalId?: string;
}) {
  const { t, i18n } = useLingui();
  const { session } = useWorkspace();
  const agentView = useAgentView();
  const agents = useQuery({
    queryKey: voiceAgentsKey(session.workspace.id),
    queryFn: ({ signal }) => api.voiceAgents(signal),
    staleTime: 60000,
  });
  const { voice, text: typed } = agents.data?.availability ?? { voice: true, text: true };
  const heading = useId();
  const phoneId = useId();
  const messageId = useId();
  const { draft, write, clear } = useDraft<{ text: string; identify: boolean; number: string }>(
    'customer-preview',
    id,
    proposalId ?? '',
  );
  const [identify, setIdentify] = useState(draft?.value.identify ?? false);
  const [number, setNumber] = useState(draft?.value.number ?? '');
  const text = draft?.value.text ?? '';
  const [conversationId, setConversationId] = useState<string>();
  const [history, setHistory] = useState<PreviewTurn[]>([]);
  const [trace, setTrace] = useState<
    Array<CustomerPreviewReply['actions'][number] & { key: string }>
  >([]);
  const [mode, setMode] = useState<'voice' | 'text' | null>(() => (text ? 'text' : null));
  const [connected, setConnected] = useState<BrowserCallState>(null);
  const [callOpen, setCallOpen] = useState(false);
  const endCall = useRef<(() => void) | undefined>(undefined);
  const mounted = useRef(false);
  const inputs = { number: identify ? number : undefined, proposalId };
  const identityReady = !identify || /^\+[1-9]\d{7,14}$/.test(number);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      endCall.current?.();
    };
  }, []);
  const call = useMutation({
    mutationFn: () =>
      browserCustomerCall(
        () => api.testCustomerCall(id, inputs),
        (message) => {
          if (!mounted.current) return;
          setConnected(message);
          if (message !== 'connected') setCallOpen(false);
        },
      ),
    onSuccess: (close) => {
      if (!mounted.current) {
        close();
        return;
      }
      endCall.current = close;
      setCallOpen(true);
    },
  });
  const replyKey = ['customer-preview-reply', id, proposalId];
  const sending = useIsMutating({ mutationKey: replyKey, exact: true }) > 0;
  const reply = useMutation({
    mutationKey: replyKey,
    mutationFn: async ({ message }: { message: string; revision: string }) => {
      const answer = await api.testCustomerReply(id, {
        ...inputs,
        text: message,
        conversationId,
      });
      if (answer.status === 'no_answer')
        return { answer, turn: { role: 'no_answer' as const, text: answer.reason ?? '' } };
      if (answer.status !== 'reply_ready' || !answer.text)
        throw new Error('The agent could not complete the reply.');
      return { answer, turn: { role: 'agent' as const, text: answer.text } };
    },
    onSuccess: ({ answer, turn }, { message, revision }) => {
      setConversationId(answer.conversationId);
      setHistory((previous) => [
        ...previous,
        { key: crypto.randomUUID(), role: 'customer', text: message },
        { key: crypto.randomUUID(), ...turn },
      ]);
      setTrace((previous) => [
        ...previous,
        ...answer.actions.map((action) => ({ ...action, key: crypto.randomUUID() })),
      ]);
      clear(revision);
    },
  });
  // Another customer starts a new test, so nothing from the last one carries over.
  const changeCustomer = (next: { identify: boolean; number: string }) => {
    setIdentify(next.identify);
    setNumber(next.number);
    reply.reset();
    call.reset();
    setConnected(null);
    if (draft) write({ text, ...next });
    setHistory([]);
    setConversationId(undefined);
    setTrace([]);
  };
  const error = mode === 'voice' ? call.error : reply.error;

  usePageShortcuts(
    typed && mode === 'text' && identityReady && !sending
      ? { label: t`Voice test`, entries: [[t`Send test message`, SUBMIT_SHORTCUT]] }
      : undefined,
  );
  return (
    <section aria-labelledby={heading} className="space-y-3 border-t border-border pt-3">
      <h3 id={heading} className="sr-only">
        <Trans>Test agent</Trans>
      </h3>
      {!voice && !typed ? (
        <Muted small>
          <Trans>Voice and chat tests are unavailable in this workspace.</Trans>
        </Muted>
      ) : (
        <>
          <Muted small>
            <Trans>Tests read live data. Nothing is changed or sent.</Trans>
            {voice && t` Test calls aren’t recorded.`}
          </Muted>
          <fieldset
            disabled={callOpen || call.isPending || sending}
            className="min-w-0 space-y-2 text-sm"
          >
            <legend className="sr-only">
              <Trans>Test customer</Trans>
            </legend>
            <Checkbox
              label={t`Use a number on a record`}
              checked={identify}
              onChange={(event) => changeCustomer({ identify: event.target.checked, number })}
            />
            {identify && (
              <label htmlFor={phoneId} className="block space-y-1">
                <Trans>Phone number with country code</Trans>
                <input
                  id={phoneId}
                  name="number"
                  className="block w-full max-w-xs rounded border border-border bg-background px-2 py-1 pointer-coarse:min-h-11"
                  type="tel"
                  dir="ltr"
                  placeholder={t`+12025550123`}
                  value={number}
                  onChange={(event) => changeCustomer({ identify, number: event.target.value })}
                />
                {!identityReady && number && (
                  <span>
                    <Trans>Use + followed by 8 to 15 digits.</Trans>
                  </span>
                )}
              </label>
            )}
          </fieldset>
          <div className="flex flex-wrap items-center gap-2">
            {(voice || callOpen) && (
              <Button
                touch
                disabled={!identityReady || call.isPending || sending}
                onClick={() => {
                  setMode('voice');
                  setConnected(null);
                  if (callOpen) {
                    endCall.current?.();
                    setCallOpen(false);
                  } else call.mutate();
                }}
              >
                {callOpen ? <PhoneOff size={15} aria-hidden /> : <Phone size={15} aria-hidden />}
                {callOpen ? t`End test call` : call.isPending ? t`Connecting…` : t`Start test call`}
              </Button>
            )}
            {typed && (
              <Button
                touch
                aria-expanded={mode === 'text'}
                disabled={callOpen || call.isPending}
                onClick={() => setMode(mode === 'text' ? null : 'text')}
              >
                <MessageSquare size={15} aria-hidden />
                <Trans>Chat with it</Trans>
              </Button>
            )}
            <span role="status" className="text-sm">
              {connected ? i18n._(CALL_STATUS[connected]) : null}
            </span>
          </div>
          {(!voice || !typed) && (
            <Muted small>
              {voice ? t`Chat tests` : t`Test calls`}{' '}
              <Trans>are unavailable in this workspace.</Trans>
            </Muted>
          )}
        </>
      )}
      {typed && mode === 'text' && (
        <div className="space-y-2">
          <ol aria-live="polite" className="space-y-2 text-sm">
            {history.map((turn) =>
              turn.role === 'no_answer' ? (
                <li key={turn.key} className="p-2 wrap-anywhere">
                  <Muted>
                    <Trans>No answer needed</Trans>
                    {turn.text && <bdi className="block">{turn.text}</bdi>}
                  </Muted>
                </li>
              ) : (
                <li
                  key={turn.key}
                  dir={textDirection(turn.text)}
                  className="whitespace-pre-wrap wrap-anywhere rounded bg-muted/50 p-2"
                >
                  <strong>
                    <bdi>{turn.role === 'agent' ? definition.name : t`You`}</bdi>
                  </strong>{' '}
                  {turn.text}
                </li>
              ),
            )}
          </ol>
          {trace.length > 0 && (
            <details className="text-sm">
              <summary className="cursor-pointer pointer-coarse:min-h-11">
                <Trans>Actions ({trace.length})</Trans>
              </summary>
              <ul className="space-y-2 pt-2">
                {trace.map(({ name, result, key }) => (
                  <li key={key}>
                    <Trans>{name} ·</Trans> {result.example ? t`Example · ` : ''}
                    {result.outcome.replaceAll('_', ' ')}
                    {result.reason && <div>{result.reason}</div>}
                    {agentView && result.output && (
                      <pre dir="ltr" className="whitespace-pre-wrap break-all">
                        {JSON.stringify(result.output, null, 2)}
                      </pre>
                    )}
                  </li>
                ))}
              </ul>
            </details>
          )}
          <form
            className="space-y-2"
            aria-labelledby={heading}
            method="post"
            onSubmit={(event) => {
              event.preventDefault();
              if (draft && text.trim() && identityReady && !sending)
                reply.mutate({ message: text.trim(), revision: draft.revision });
            }}
          >
            <label htmlFor={messageId} className="block text-sm font-medium">
              <Trans>Message</Trans>
            </label>
            <textarea
              id={messageId}
              onKeyDown={submitOnShortcut}
              name="message"
              required
              maxLength={8000}
              value={text}
              dir={textDirection(text)}
              onChange={(event) => write({ text: event.target.value, identify, number })}
              className="block min-h-16 w-full rounded border border-border bg-background p-2 text-sm"
            />
            <Button
              touch
              variant="primary"
              type="submit"
              disabled={!identityReady || sending || !text.trim()}
              shortcut={identityReady && !sending ? SUBMIT_SHORTCUT : null}
            >
              {sending ? t`Awaiting reply…` : t`Send`}
            </Button>
          </form>
        </div>
      )}
      {mode && error && (
        <Notice error>
          {mode === 'voice'
            ? t`The test call stopped. Check your microphone and connection.`
            : t`Couldn’t confirm the reply. Check the conversation before trying again.`}
        </Notice>
      )}
    </section>
  );
}
