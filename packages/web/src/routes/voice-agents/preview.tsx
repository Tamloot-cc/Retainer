import type {
  CustomerDisclosure,
  CustomerPreviewReply,
  FeatureBuildProblem,
  VoicePublicationReview,
} from '@retainer/sdk';
import type { CustomerTranscript, VoiceAgentDefinition } from '@retainer/shared';
import { useIsMutating, useMutation, useQuery } from '@tanstack/react-query';
import { MessageSquare, Phone, PhoneOff } from 'lucide-react';
import { Fragment, useEffect, useId, useRef, useState } from 'react';
import { api, useWorkspace } from '../../api/client.js';
import { Button, Checkbox, Muted, Notice } from '../../ui/index.js';
import { SUBMIT_SHORTCUT, submitOnShortcut } from '../../ui/keyboard.js';
import { usePageShortcuts } from '../../ui/shortcut-page.js';
import { Instructions, ReviewFields } from '../agent/automation.js';
import { useDraft } from '../draft.js';
import { browserCustomerCall } from './audio.js';

export const voiceAgentsKey = (workspace: string) => [workspace, 'voice-agents'] as const;

export function missingVoiceOwners(
  review: VoicePublicationReview | undefined,
  actor: { id: string },
) {
  return {
    otherOwners: review?.missingOwners.filter(({ id }) => id !== actor.id) ?? [],
    ownAccess: review?.missingOwners.some(({ id }) => id === actor.id),
  };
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
  const { voice, language, instructions, knowledge } = definition;
  const access =
    disclosure &&
    ([
      ['Matches', disclosure.match],
      ['Can hear', disclosure.hear],
      ['Can change or call', disclosure.change],
      ['Accounts', disclosure.accounts],
    ] as const);
  const settings = [
    ['Outbound', voice.outboundGreeting],
    ['Voice', voice.voice],
    ['Speaking style', voice.style],
    ['Writing style', definition.text.style],
  ] as const;
  return (
    <>
      <ReviewFields>
        <dt>Instructions</dt>
        <dd className="whitespace-pre-wrap" dir="auto">
          <Instructions text={instructions} />
        </dd>
        <dt>Language</dt>
        <dd dir="auto">{language}</dd>
        <dt>Recording</dt>
        <dd>{voice.record ? 'On when available' : 'Off'}</dd>
      </ReviewFields>
      <details className="text-sm space-y-2">
        <summary className="cursor-pointer font-medium pointer-coarse:min-h-11">
          Greeting and settings
        </summary>
        <ReviewFields>
          <dt>Greeting</dt>
          <dd dir="auto">{voice.greeting}</dd>
          {settings.map(([label, value]) =>
            value ? (
              <Fragment key={label}>
                <dt>{label}</dt>
                <dd dir="auto">{value}</dd>
              </Fragment>
            ) : null,
          )}
          {knowledge && (
            <>
              <dt>Knowledge</dt>
              <dd dir="auto" className="whitespace-pre-wrap">
                {knowledge}
              </dd>
            </>
          )}
          <dt>Call length</dt>
          <dd>Up to {voice.maxSeconds} seconds</dd>
        </ReviewFields>
      </details>
      {access && (
        <section className="space-y-2 text-sm">
          <h3 className="font-medium">What a caller or sender can access</h3>
          <ReviewFields>
            {access.map(([label, entries]) =>
              entries.length ? (
                <Fragment key={label}>
                  <dt>{label}</dt>
                  <dd>
                    <ul className="space-y-1">
                      {[...new Set(entries)].map((entry) => (
                        <li key={entry}>
                          <bdi>{entry}</bdi>
                        </li>
                      ))}
                    </ul>
                  </dd>
                </Fragment>
              ) : null,
            )}
          </ReviewFields>
          {disclosure.calls && (
            <p>Jobs can place calls through this agent. Anyone who answers has the same access.</p>
          )}
        </section>
      )}
      {warnings.length > 0 && (
        <details className="text-sm">
          <summary className="cursor-pointer font-medium pointer-coarse:min-h-11">
            Suggestions ({warnings.length})
          </summary>
          <ul className="space-y-1 pt-2 wrap-anywhere">
            {warnings.map(({ path, message }) => (
              <li key={path + message}>
                {path && <bdi>{path} · </bdi>}
                {message}
              </li>
            ))}
          </ul>
        </details>
      )}
    </>
  );
}

export function CustomerPreview({
  id,
  definition,
  proposalId,
}: {
  id: string;
  definition: VoiceAgentDefinition;
  proposalId?: string;
}) {
  const { session } = useWorkspace();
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
  const [history, setHistory] = useState<Array<CustomerTranscript[number] & { key: string }>>([]);
  const [trace, setTrace] = useState<
    Array<CustomerPreviewReply['actions'][number] & { key: string }>
  >([]);
  const [mode, setMode] = useState<'voice' | 'text' | null>(() => (text ? 'text' : null));
  const [connected, setConnected] = useState<string | null>(null);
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
          if (message !== 'Call connected') setCallOpen(false);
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
      if (answer.status !== 'reply_ready' || !answer.text)
        throw new Error('The agent could not complete the reply.');
      return { answer, text: answer.text };
    },
    onSuccess: ({ answer, text }, { message, revision }) => {
      const at = new Date().toISOString();
      setConversationId(answer.conversationId);
      setHistory((previous) => [
        ...previous,
        { key: crypto.randomUUID(), role: 'customer', text: message, at },
        { key: crypto.randomUUID(), role: 'agent', text, at },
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
      ? { label: 'Voice test', entries: [['Send test message', SUBMIT_SHORTCUT]] }
      : undefined,
  );
  return (
    <section aria-labelledby={heading} className="space-y-3 border-t border-border pt-3">
      <h3 id={heading} className="sr-only">
        Test agent
      </h3>
      {!voice && !typed ? (
        <Muted small>Voice and chat tests are unavailable in this workspace.</Muted>
      ) : (
        <>
          <Muted small>
            Tests can read records but won’t make changes or send messages.
            {voice && ' Test calls aren’t recorded.'}
          </Muted>
          <fieldset
            disabled={callOpen || call.isPending || sending}
            className="min-w-0 space-y-2 text-sm"
          >
            <legend className="sr-only">Test customer</legend>
            <Checkbox
              label="Use a number on a record"
              checked={identify}
              onChange={(event) => changeCustomer({ identify: event.target.checked, number })}
            />
            {identify && (
              <label htmlFor={phoneId} className="block space-y-1">
                Phone number with country code
                <input
                  id={phoneId}
                  name="number"
                  className="block w-full max-w-xs rounded border border-border bg-background px-2 py-1 pointer-coarse:min-h-11"
                  type="tel"
                  dir="ltr"
                  placeholder="+12025550123"
                  value={number}
                  onChange={(event) => changeCustomer({ identify, number: event.target.value })}
                />
                {!identityReady && number && <span>Use + followed by 8 to 15 digits.</span>}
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
                {callOpen ? 'End test call' : call.isPending ? 'Connecting…' : 'Start test call'}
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
                Chat with it
              </Button>
            )}
            <span role="status" className="text-sm">
              {connected}
            </span>
          </div>
          {(!voice || !typed) && (
            <Muted small>
              {voice ? 'Chat tests' : 'Test calls'} are unavailable in this workspace.
            </Muted>
          )}
        </>
      )}
      {typed && mode === 'text' && (
        <div className="space-y-2">
          <ol aria-live="polite" className="space-y-2 text-sm">
            {history.map((turn) => (
              <li
                key={turn.key}
                className="whitespace-pre-wrap wrap-anywhere rounded bg-muted/50 p-2"
              >
                <strong>{turn.role === 'agent' ? definition.name : 'You'}</strong> {turn.text}
              </li>
            ))}
          </ol>
          {trace.length > 0 && (
            <details className="text-sm">
              <summary className="cursor-pointer pointer-coarse:min-h-11">
                Actions ({trace.length})
              </summary>
              <ul className="space-y-2 pt-2">
                {trace.map(({ name, result, key }) => (
                  <li key={key}>
                    {name} · {result.example ? 'Example · ' : ''}
                    {result.outcome.replaceAll('_', ' ')}
                    {result.reason && <div>{result.reason}</div>}
                    {result.output && (
                      <pre className="whitespace-pre-wrap break-all">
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
              Message
            </label>
            <textarea
              id={messageId}
              onKeyDown={submitOnShortcut}
              name="message"
              required
              maxLength={8000}
              value={text}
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
              {sending ? 'Awaiting reply…' : 'Send'}
            </Button>
          </form>
        </div>
      )}
      {mode && error && <Notice error>{error.message}</Notice>}
    </section>
  );
}
