import type { CustomerDisclosure, CustomerPreviewReply } from '@retainer/sdk';
import type { CustomerAgentDefinition, CustomerTranscript } from '@retainer/shared';
import { useIsMutating, useMutation } from '@tanstack/react-query';
import { useEffect, useId, useRef, useState } from 'react';
import { api } from '../../api/client.js';
import { Button, Muted, Notice, Radio } from '../../ui/index.js';
import { SUBMIT_SHORTCUT, submitOnShortcut } from '../../ui/keyboard.js';
import { usePageShortcuts } from '../../ui/shortcut-page.js';
import { useDraft } from '../draft.js';
import { browserCustomerCall } from './audio.js';

export function CustomerDisclosurePanel({ disclosure }: { disclosure: CustomerDisclosure }) {
  return (
    <section className="space-y-2 text-sm">
      <p className="font-medium">What a caller or sender can access</p>
      <dl className="grid gap-2 sm:grid-cols-2">
        {(
          [
            ['Matching phone fields', disclosure.match],
            ['Can read or hear', disclosure.hear],
            ['Can change or call', disclosure.change],
            ['Account owners', disclosure.accounts],
          ] as const
        ).map(([label, entries]) => (
          <div key={label}>
            <dt className="font-medium">{label}</dt>
            <dd className="text-muted-foreground">
              {entries.length > 1 ? (
                <ul className="list-disc ps-4">
                  {[...new Set(entries)].map((entry) => (
                    <li key={entry}>{entry}</li>
                  ))}
                </ul>
              ) : (
                (entries[0] ?? 'None')
              )}
            </dd>
          </div>
        ))}
      </dl>
      {disclosure.calls && (
        <p>
          This agent can also place calls. A job decides whom it calls and why, and whoever picks up
          can hear and change the same.
        </p>
      )}
    </section>
  );
}

export function CustomerPreview({
  id,
  definition,
  proposalId,
}: {
  id: string;
  definition: CustomerAgentDefinition;
  proposalId?: string;
}) {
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
  const choose = (value: boolean) => {
    setIdentify(value);
    if (draft) write({ text, identify: value, number });
    setHistory([]);
    setConversationId(undefined);
    setTrace([]);
  };
  const error = mode === 'voice' ? call.error : reply.error;

  usePageShortcuts(
    mode === 'text' && identityReady && !sending
      ? { label: 'Customer agent test', entries: [['Send test message', SUBMIT_SHORTCUT]] }
      : undefined,
  );
  return (
    <section aria-labelledby={heading} className="space-y-3 border-t border-border pt-3">
      <h3 id={heading} className="font-medium">
        Try {definition.name}
      </h3>
      <Muted small>
        Record reads use your access. Writes and extension tools return examples. Preview audio goes
        to the voice model and is excluded from recordings.
      </Muted>
      <fieldset
        disabled={callOpen || call.isPending || sending}
        className="flex flex-wrap gap-3 text-sm"
      >
        <legend className="font-medium">Test customer</legend>
        <Radio
          name={phoneId}
          checked={!identify}
          onChange={() => choose(false)}
          label="Unknown number"
        />
        <Radio
          name={phoneId}
          checked={identify}
          onChange={() => choose(true)}
          label="Number on a record"
        />
        {identify && (
          <label htmlFor={phoneId} className="flex flex-wrap items-center gap-2">
            International phone number (include + and country code)
            <input
              id={phoneId}
              name="number"
              className="rounded border border-border bg-background px-2 py-1"
              type="tel"
              value={number}
              onChange={(event) => {
                setNumber(event.target.value);
                if (draft) write({ text, identify, number: event.target.value });
                setHistory([]);
                setConversationId(undefined);
                setTrace([]);
              }}
            />
          </label>
        )}
      </fieldset>
      <div className="flex flex-wrap gap-2">
        <Button
          size="small"
          type="button"
          variant="outline"
          aria-pressed={mode === 'voice'}
          onClick={() => setMode('voice')}
        >
          Talk to it
        </Button>
        <Button
          size="small"
          type="button"
          variant="outline"
          aria-pressed={mode === 'text'}
          disabled={callOpen || call.isPending}
          onClick={() => setMode('text')}
        >
          Chat with it
        </Button>
      </div>
      {mode === 'voice' && (
        <div className="flex flex-wrap items-center gap-2">
          <Button
            size="small"
            type="button"
            disabled={!identityReady || call.isPending}
            onClick={() => {
              if (callOpen) {
                endCall.current?.();
                setCallOpen(false);
                setConnected(null);
              } else {
                setConnected(null);
                call.mutate();
              }
            }}
          >
            {callOpen ? 'End test call' : call.isPending ? 'Connecting…' : 'Start test call'}
          </Button>
          <span role="status" className="text-sm">
            {connected}
          </span>
        </div>
      )}
      {mode === 'text' && (
        <div className="space-y-2">
          <ol aria-live="polite" className="space-y-2 text-sm">
            {history.map((turn) => (
              <li key={turn.key} className="whitespace-pre-wrap rounded bg-muted/50 p-2">
                <strong>{turn.role === 'agent' ? definition.name : 'You'}</strong> {turn.text}
              </li>
            ))}
          </ol>
          {trace.length > 0 && (
            <details className="text-sm">
              <summary>Actions ({trace.length})</summary>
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
              size="small"
              type="submit"
              disabled={!identityReady || sending || !text.trim()}
              shortcut={identityReady && !sending ? SUBMIT_SHORTCUT : null}
            >
              {sending ? 'Awaiting reply…' : 'Send'}
            </Button>
          </form>
        </div>
      )}
      {error && <Notice error>{error.message}</Notice>}
    </section>
  );
}
