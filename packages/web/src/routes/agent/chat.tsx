import { useChat } from '@ai-sdk/react';
import { msg } from '@lingui/core/macro';
import { Trans, useLingui } from '@lingui/react/macro';
import type { AgentChatDetail } from '@retainer/sdk';
import { suggestedReplies } from '@retainer/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useLocation, useNavigate, useParams, useSearch } from '@tanstack/react-router';
import { MessageSquarePlus, Trash2 } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api, useWorkspace } from '../../api/client.js';
import { textDirection } from '../../ui/direction.js';
import {
  Button,
  Dialog,
  Empty,
  Loading,
  LogoMark,
  Notice,
  Page,
  RelativeTime,
} from '../../ui/index.js';
import { MessageScroller, MessageScrollerItem } from '../../ui/message.js';
import { AgentBreadcrumbs } from '../agents/parts.js';
import { agentsKey } from '../agents/state.js';
import { dashboardKey } from '../dashboards/keys.js';
import { useDraft } from '../draft.js';
import { jobsKey } from '../jobs/model.js';
import { failedToLoad, QueryError } from '../state.js';
import { useSimple } from '../view.js';
import { AutomationBreadcrumbs } from './automation-breadcrumbs.js';
import type { ChatsSearch } from './chats-search.js';
import { type ChatDraft, Composer } from './composer.js';
import { firstMessages, newChat } from './first-message.js';
import { ChatMessages } from './messages.js';
import {
  agentKey,
  avatarMood,
  CHAT_OVER,
  type ChatMessage,
  MOOD_TEXT,
  messageText,
  RETRYABLE,
  sendErrorText,
  turnEnd,
} from './model.js';
import { chatStarter } from './starter.js';
import { chatTransport } from './transport.js';

const ABOUT = msg`It reads your records, searches the web and saves what it learns. It never overrides a person’s changes. Only you can see your chats.`;

/** The column a chat's thread and message box share. */
const COLUMN = 'mx-auto w-full max-w-3xl px-4 md:px-8';

/** One-click questions for an empty chat (shadcn/ui Suggestion). They work in any workspace. */
const SUGGESTIONS = [
  msg`What should I follow up on?`,
  msg`What happened in my recent conversations?`,
  msg`How is this workspace set up?`,
  msg`What do you remember about me?`,
];

function Suggestions({ onSend, disabled }: { onSend: (text: string) => void; disabled?: boolean }) {
  const { t, i18n } = useLingui();
  const simple = useSimple();
  return (
    <ul aria-label={t`Suggestions`} className="flex flex-wrap gap-2">
      {(simple ? SUGGESTIONS.slice(0, 2) : SUGGESTIONS).map((suggestion) => (
        <li key={suggestion.id} className="min-w-0 max-w-full">
          <Button
            size="small"
            disabled={disabled}
            className="h-auto min-h-8 max-w-full rounded-full px-3 py-1.5 text-start font-normal whitespace-normal wrap-anywhere md:min-h-7 md:py-1 pointer-coarse:min-h-11"
            onClick={() => onSend(i18n._(suggestion))}
          >
            {i18n._(suggestion)}
          </Button>
        </li>
      ))}
    </ul>
  );
}

/**
 * `/chat`: the person's chats with the agent, newest first, and a box to start one.
 * With `?new=`, show the feature's steps and preselect its skill. Nothing is
 * created until the person sends.
 */
export function ChatsPage() {
  const { t, i18n } = useLingui();
  const { session, schema, staff } = useWorkspace();
  const search = useSearch({ strict: false }) as ChatsSearch;
  const starter = chatStarter(search, session, schema, staff, i18n);
  const navigate = useNavigate();

  const calendar = useLocation({
    select: ({ state }) => ({
      draft:
        'calendarDraft' in state && typeof state.calendarDraft === 'string'
          ? state.calendarDraft
          : undefined,
      id:
        'calendarDraftId' in state && typeof state.calendarDraftId === 'string'
          ? state.calendarDraftId
          : '',
    }),
  });
  const { draft, write, clear, restore } = useDraft<ChatDraft>(
    'new-chat',
    search.new ?? '',
    search.object ?? '',
    calendar.id,
  );
  // Removing the preset returns to the normal composer, keeping the typed draft.
  const kind = draft?.value.skill === undefined ? starter?.skill.kind : draft.value.skill?.kind;
  const creating =
    kind === starter?.skill.kind && (kind === 'automation' || kind === 'agent') ? kind : undefined;
  const title = creating === 'agent' ? t`New agent` : creating ? t`New automation` : t`Chat`;
  const chats = useQuery({
    queryKey: [...agentKey(session.workspace.id), 'chats'],
    queryFn: ({ signal }) => api.agentChats(signal),
    enabled: !creating,
  });
  const start = useMutation({
    mutationFn: ({ text }: { text?: string; revision?: string }) => newChat(text),
    onSuccess: (chat, { revision }) => {
      if (revision) clear(revision);
      void navigate({ to: '/chat/$id', params: { id: chat.id } });
    },
  });
  useEffect(() => {
    if (!calendar.draft) return;
    restore({ text: calendar.draft, mentions: [] });
    // The composer now owns the draft. Back should reopen an empty composer after sending.
    void navigate({
      to: '/chat',
      replace: true,
      search: true,
      resetScroll: false,
      state: (previous) => ({ ...previous, calendarDraft: undefined }),
    });
  }, [calendar.draft, navigate, restore]);
  const list = [...(chats.data?.chats ?? [])].sort((a, b) =>
    (b.lastActiveAt ?? b.createdAt).localeCompare(a.lastActiveAt ?? a.createdAt),
  );
  return (
    <Page
      title={title}
      breadcrumbs={
        creating === 'agent' ? (
          <AgentBreadcrumbs />
        ) : creating ? (
          <AutomationBreadcrumbs />
        ) : undefined
      }
      hint={(kind === starter?.skill.kind && starter?.about) || i18n._(ABOUT)}
      actions={
        !creating && (
          <Button touch onClick={() => start.mutate({})} disabled={start.isPending}>
            <MessageSquarePlus size={14} /> <Trans>New chat</Trans>
          </Button>
        )
      }
    >
      <div className="flex flex-col gap-3">
        <Composer
          draft={
            draft?.value ?? (calendar.draft ? { text: calendar.draft, mentions: [] } : undefined)
          }
          onDraft={write}
          busy={start.isPending}
          onSend={(text) => start.mutate({ text, revision: draft?.revision })}
          initialSkill={starter?.skill}
          startingChat
        />
        {creating && !draft?.value.text.trim() && (
          <div className="flex flex-wrap gap-2">
            {[
              ...(creating === 'agent' || session.jobsAvailable ? [t`Follow up with someone`] : []),
              ...(creating === 'agent' || session.voiceAvailable ? [t`Answer customer calls`] : []),
            ].map((example) => (
              <Button
                key={example}
                touch
                variant="outline"
                onClick={() => write({ text: example, mentions: [], skill: { kind: creating } })}
              >
                {example}
              </Button>
            ))}
          </div>
        )}
        {!starter && (
          <Suggestions disabled={start.isPending} onSend={(text) => start.mutate({ text })} />
        )}
      </div>
      {start.error ? <Notice error>{sendErrorText(start.error, i18n)}</Notice> : null}
      {creating ? null : failedToLoad(chats) ? (
        <QueryError
          error={chats.error}
          title={t`Couldn’t load chats`}
          retry={() => void chats.refetch()}
          retrying={chats.isFetching}
        />
      ) : !chats.data ? (
        <Loading>
          <Trans>Loading your chats…</Trans>
        </Loading>
      ) : list.length ? (
        <section aria-label={t`Your chats`} className="flex flex-col">
          <h2 className="mb-2 text-sm font-medium text-muted-foreground">
            <Trans>Your chats</Trans>
          </h2>
          <ul className="divide-y divide-border rounded-lg border border-border">
            {list.map((chat) => (
              <li key={chat.id}>
                <Link
                  to="/chat/$id"
                  params={{ id: chat.id }}
                  className="flex items-center gap-3 px-3 py-2.5 text-sm hover:bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                >
                  <span className="flex min-w-0 flex-1">
                    <span className="truncate" dir={textDirection(chat.title ?? '')}>
                      {chat.title || t`Untitled chat`}
                    </span>
                  </span>
                  {chat.client === 'whatsapp' ? (
                    <span className="shrink-0 text-xs text-muted-foreground">
                      <Trans>WhatsApp</Trans>
                    </span>
                  ) : null}
                  {chat.status === 'running' ? (
                    <span className="shrink-0 text-xs text-muted-foreground">
                      <Trans>Answering…</Trans>
                    </span>
                  ) : null}
                  <span className="shrink-0 text-xs text-muted-foreground">
                    <RelativeTime at={chat.lastActiveAt ?? chat.createdAt} />
                  </span>
                </Link>
              </li>
            ))}
          </ul>
        </section>
      ) : (
        <Empty title={t`No chats yet`} />
      )}
    </Page>
  );
}

/** `/chat/:id`: one chat. Loads the saved messages, then streams each new turn. */
export function ChatPage() {
  const { id } = useParams({ strict: false }) as { id: string };
  return <ChatThread id={id} />;
}

export function ChatThread({ id, panelTitle }: { id: string; panelTitle?: string }) {
  const { t } = useLingui();
  const { session } = useWorkspace();
  const key = [...agentKey(session.workspace.id), 'chat', id];
  const detail = useQuery({
    queryKey: key,
    queryFn: ({ signal }) => api.agentChat(id, signal),
    // A turn still running from an earlier visit, or one still stopping (a step it was
    // on may yet be saved): check back until it ends (spec §6.5).
    refetchInterval: (query) =>
      query.state.data?.running || query.state.data?.stopping ? 2500 : false,
  });
  // A failed refetch keeps the chat: unmounting it would drop a live turn or a refused message.
  if (failedToLoad(detail))
    return (
      <Page title={t`Chat`} eyebrow={t`Chat`} eyebrowLink={{ to: '/chat' }}>
        <QueryError
          error={detail.error}
          title={t`Couldn’t load this chat`}
          retry={() => void detail.refetch()}
          retrying={detail.isFetching}
        />
      </Page>
    );
  if (!detail.data)
    return (
      <Page title={t`Chat`} eyebrow={t`Chat`} eyebrowLink={{ to: '/chat' }}>
        <Loading>
          <Trans>Loading the chat…</Trans>
        </Loading>
      </Page>
    );
  return (
    <Conversation
      key={id}
      chat={detail.data}
      updatedAt={detail.dataUpdatedAt}
      panelTitle={panelTitle}
    />
  );
}

/** `updatedAt`: when `chat` was fetched. */
function Conversation({
  chat,
  updatedAt,
  panelTitle,
}: {
  chat: AgentChatDetail;
  updatedAt: number;
  panelTitle?: string;
}) {
  const { t, i18n } = useLingui();
  const { session } = useWorkspace();
  const client = useQueryClient();
  const navigate = useNavigate();
  const transport = useMemo(() => chatTransport(chat.id), [chat.id]);
  const { draft, write, clear, restore } = useDraft<ChatDraft>('chat', chat.id);
  const submittedDraft = useRef<ChatDraft>(undefined);
  const [outcome, setOutcome] = useState<'done' | 'error' | null>(null);
  const typing = !!draft?.value.text.trim();
  const field = useRef<HTMLTextAreaElement>(null);
  const updateDraft = useCallback(
    (draft: ChatDraft) => {
      write(draft);
      setOutcome((current) => (current === 'error' ? null : current));
    },
    [write],
  );
  // Puts one of the person's messages back in the box, focused with the cursor at its end.
  const edit = useCallback(
    (text: string) => {
      updateDraft({ text, mentions: [] });
      requestAnimationFrame(() => {
        field.current?.focus();
        field.current?.setSelectionRange(text.length, text.length);
      });
    },
    [updateDraft],
  );
  const [deleting, setDeleting] = useState(false);
  const [stopError, setStopError] = useState<string | null>(null);
  // Messages refused before a turn started, shown after the saved ones until the next send.
  const [refused, setRefused] = useState<ChatMessage[]>([]);
  const received = useRef<string | null>(null);
  const streamedReplies = useRef<string[]>([]);
  // Saved messages replace the stream after each turn. Keep the buttons for
  // this visit, tied to the same question across both copies.
  const [replyOffer, setReplyOffer] = useState<{ questionId: string; replies: string[] } | null>(
    null,
  );
  const exchangeKeys = useRef(new Map<string, string>());
  const detailKey = [...agentKey(session.workspace.id), 'chat', chat.id];
  // The list's titles and times, and this chat: its title (set by its first message)
  // and its saved messages, which replace the streamed ones once a turn ends.
  const refresh = () =>
    Promise.all([
      client.invalidateQueries({ queryKey: [...agentKey(session.workspace.id), 'chats'] }),
      client.invalidateQueries({ queryKey: detailKey }),
    ]);
  const { messages, sendMessage, status, error, stop, setMessages, clearError } =
    useChat<ChatMessage>({
      id: chat.id,
      messages: chat.messages as ChatMessage[],
      transport,
      // The runtime sends `data-received` once it has claimed the turn and saved the message.
      onData: (part) => {
        if (
          part.type === 'data-received' &&
          part.data &&
          typeof part.data === 'object' &&
          'messageId' in part.data &&
          typeof part.data.messageId === 'string'
        ) {
          received.current = part.data.messageId;
          submittedDraft.current = undefined;
        } else if (part.type === 'data-suggested-replies') {
          streamedReplies.current = suggestedReplies(part.data);
        }
      },
      onFinish: ({ isAbort, isError, messages: shown }) => {
        // Refused before a turn started (another turn running or stopping, today's
        // limit, the agent unavailable): the saved copy has no trace of the message, so
        // it stays on screen after the saved copy, with the refusal.
        const last = shown.at(-1);
        const question = shown.findLast((message) => message.role === 'user');
        if (received.current && question) exchangeKeys.current.set(received.current, question.id);
        const ending =
          last?.role === 'assistant' ? last.parts.map(turnEnd).findLast(Boolean) : undefined;
        if (isAbort || ending === 'cancelled') setOutcome(null);
        else if (isError || (ending && ending !== 'completed')) setOutcome('error');
        else if (last?.role === 'assistant') setOutcome('done');
        if (
          !isAbort &&
          !isError &&
          !ending &&
          last?.role === 'assistant' &&
          question &&
          received.current &&
          streamedReplies.current.length
        ) {
          setReplyOffer({ questionId: question.id, replies: streamedReplies.current });
        }
        streamedReplies.current = [];
        // Moved, not copied: until the saved copy lands it would show twice.
        if (isError && !isAbort && !received.current && last?.role === 'user') {
          if (submittedDraft.current) restore(submittedDraft.current);
          setMessages(shown.slice(0, -1));
          setRefused((before) => [...before, last]);
        }
        submittedDraft.current = undefined;
        void turnSettled();
      },
    });
  const busy = status === 'submitted' || status === 'streaming';
  // A turn running from before this page opened: show what was saved, and its end once it lands.
  const runningBefore = chat.running && !busy;
  // The server's copy is the chat (agent spec §6.1): it has every turn's ending. It
  // replaces what was streamed once fetched after the turn on this page ended (its end,
  // or Stop); a copy fetched mid-turn (a focus refetch) never replaces the stream.
  const staleBefore = useRef(0);
  const turnSettled = () => {
    staleBefore.current = Date.now();
    return Promise.all([
      refresh(),
      client.invalidateQueries({ queryKey: [...jobsKey(session.workspace.id), 'draft'] }),
      client.invalidateQueries({ queryKey: [session.workspace.id, 'automations'] }),
      client.invalidateQueries({ queryKey: agentsKey(session.workspace.id) }),
      client.invalidateQueries({ queryKey: [session.workspace.id, 'views'] }),
      client.invalidateQueries({ queryKey: dashboardKey(session.workspace.id) }),
    ]);
  };
  useEffect(() => {
    if (!busy && updatedAt >= staleBefore.current) setMessages(chat.messages as ChatMessage[]);
  }, [busy, updatedAt, chat.messages, setMessages]);

  const send = (text: string) => {
    staleBefore.current = Number.POSITIVE_INFINITY;
    received.current = null;
    streamedReplies.current = [];
    setReplyOffer(null);
    setRefused([]);
    clearError();
    setOutcome(null);
    setStopError(null);
    void sendMessage({ text });
  };
  const sendDraft = (text: string) => {
    submittedDraft.current = draft?.value;
    if (draft) clear(draft.revision);
    send(text);
  };
  const first = useRef(firstMessages.get(chat.id));
  // biome-ignore lint/correctness/useExhaustiveDependencies: sends the handed-over message once.
  useEffect(() => {
    const text = first.current;
    if (!text || runningBefore || chat.stopping) return;
    first.current = undefined;
    firstMessages.delete(chat.id);
    send(text);
  }, [chat.id, runningBefore, chat.stopping]);

  const cancel = useMutation({
    mutationFn: () => api.cancelAgentChat(chat.id),
    onError: () => setStopError('stop'),
    // Stop cut the stream that would have carried the turn's ending: the saved chat,
    // fetched once the cancel lands, has it.
    onSettled: turnSettled,
  });
  const onStop = () => {
    setOutcome(null);
    cancel.mutate();
    stop();
  };
  const remove = useMutation({
    mutationFn: () => api.deleteAgentChat(chat.id),
    onSuccess: () => {
      if (draft) clear(draft.revision);
      void refresh();
      void navigate({ to: '/chat' });
    },
  });

  const lastEnding = messages.at(-1)?.parts.map(turnEnd).findLast(Boolean);
  const over = lastEnding !== undefined && CHAT_OVER.has(lastEnding);
  // A turn is going (this page's, or one running from before): nothing new can be sent.
  const working = busy || runningBefore;
  const locked = working || over;
  const stopping = cancel.isPending || !!chat.stopping;
  const mood = avatarMood({ status, messages, typing, outcome, running: runningBefore, stopping });
  // Sent, and no part of the answer has arrived yet.
  const awaitingAnswer =
    mood === 'thinking' && status === 'submitted' && messages.at(-1)?.role === 'user';
  const showIntro = messages.length === 0 && refused.length === 0 && !awaitingAnswer;
  const avatarInThread =
    showIntro || (refused.length === 0 && messages.at(-1)?.role === 'assistant');
  const showProgress = stopping || (mood === 'working' && runningBefore);
  const moodMessage = stopping
    ? MOOD_TEXT.stopping
    : mood === 'working' && runningBefore
      ? msg`Still working on your last message…`
      : MOOD_TEXT[mood];
  // The last answer ended short of done and the chat can go on: offer to ask again.
  const retryable =
    !locked &&
    !stopping &&
    lastEnding !== undefined &&
    RETRYABLE.has(lastEnding) &&
    messages.at(-1)?.role === 'assistant';
  const question = messages.findLast((message) => message.role === 'user');
  const lastQuestion = messageText(question ?? { parts: [] });
  const replies =
    replyOffer &&
    !locked &&
    !stopping &&
    !typing &&
    !lastEnding &&
    question &&
    (exchangeKeys.current.get(question.id) ?? question.id) === replyOffer.questionId
      ? replyOffer.replies
      : [];
  const title = panelTitle || chat.title || t`New chat`;
  // Stable, so the memoized answers don't render again on every keystroke.
  const again = useRef(() => {});
  again.current = () => send(lastQuestion);
  const retry = useCallback(() => again.current(), []);
  return (
    <Page
      layout="fill"
      eyebrow={t`Chat`}
      eyebrowLink={{ to: '/chat' }}
      title={
        <span dir={textDirection(title)} className="block truncate">
          {title}
        </span>
      }
      actions={
        panelTitle ? undefined : (
          <>
            <Button size="small" asChild touch>
              <Link to="/chat">
                <MessageSquarePlus size={14} /> <Trans>New chat</Trans>
              </Link>
            </Button>
            <Button
              size="iconSmall"
              variant="ghost"
              touch
              aria-label={t`Delete chat`}
              title={t`Delete chat`}
              onClick={() => setDeleting(true)}
            >
              <Trash2 size={14} />
            </Button>
          </>
        )
      }
    >
      <MessageScroller label={t`Messages`} className="flex-1" contentClassName={`${COLUMN} py-6`}>
        {showIntro ? (
          <MessageScrollerItem messageId="intro">
            <div className="flex flex-col gap-4">
              <div className="flex items-start gap-3">
                <LogoMark mood={mood} />
                <p className="pt-1 text-sm text-muted-foreground">
                  {panelTitle
                    ? t`What do you want to change?`
                    : t`Ask anything about your workspace.`}
                </p>
              </div>
              {locked || panelTitle ? null : (
                <div className="ps-10">
                  <Suggestions onSend={send} />
                </div>
              )}
            </div>
          </MessageScrollerItem>
        ) : (
          <ChatMessages
            scroller
            exchangeKeys={exchangeKeys.current}
            chatId={chat.id}
            preparedBuilds={chat.preparedBuilds === true}
            messages={refused.length > 0 ? [...messages, ...refused] : messages}
            streaming={status === 'streaming'}
            waiting={awaitingAnswer}
            stoppingMessageId={chat.stopping ? chat.messages.at(-1)?.id : undefined}
            mood={mood}
            onEdit={locked ? undefined : edit}
            onRetry={retryable && lastQuestion ? retry : undefined}
            afterLastAnswer={
              replies.length > 0 ? (
                // biome-ignore lint/a11y/noRedundantRoles: Safari drops list semantics on flex lists.
                <ul role="list" aria-label={t`Suggested replies`} className="flex flex-wrap gap-2">
                  {replies.map((reply) => (
                    <li className="min-w-0 max-w-full" key={reply}>
                      <Button
                        size="small"
                        className="h-auto min-h-8 min-w-8 max-w-full rounded-2xl py-1.5 text-start font-normal whitespace-normal [overflow-wrap:anywhere] md:h-auto pointer-coarse:min-h-11 pointer-coarse:min-w-11"
                        onClick={(event) => {
                          if (event.detail === 0) field.current?.focus({ preventScroll: true });
                          send(reply);
                        }}
                      >
                        <bdi>{reply}</bdi>
                      </Button>
                    </li>
                  ))}
                </ul>
              ) : undefined
            }
          />
        )}
      </MessageScroller>
      <div className="shrink-0 bg-background">
        <div className={`${COLUMN} flex flex-col gap-2 pt-1 pb-4`}>
          {/* Announce each step, and show a visible status for cancellation or a turn
              already running when the page opened. */}
          <p
            role="status"
            className={
              showProgress ? 'flex items-center gap-2 text-xs text-muted-foreground' : 'sr-only'
            }
          >
            {showProgress && !avatarInThread && mood !== 'error' ? <LogoMark mood={mood} /> : null}
            {moodMessage ? i18n._(moodMessage) : ''}
          </p>
          {error ? (
            <Notice error onDismiss={clearError}>
              <span className="flex items-center gap-2">
                {!avatarInThread ? <LogoMark mood="error" /> : null}
                {sendErrorText(error, i18n)}
              </span>
            </Notice>
          ) : null}
          {stopError ? (
            <Notice error onDismiss={() => setStopError(null)}>
              {t`The agent couldn't be stopped. Try again.`}
            </Notice>
          ) : null}
          {over ? (
            <Notice announce={false}>
              <Trans>This chat can’t continue. </Trans>
              <Link to="/chat" className="underline">
                <Trans>Start a new chat</Trans>
              </Link>
              <Trans> to keep going.</Trans>
            </Notice>
          ) : (
            <Composer
              field={field}
              draft={draft?.value}
              onDraft={updateDraft}
              busy={working}
              onSend={sendDraft}
              onStop={working ? onStop : undefined}
            />
          )}
        </div>
      </div>
      <Dialog
        open={deleting}
        onOpenChange={setDeleting}
        title={t`Delete this chat?`}
        description={t`This can’t be undone. What the agent saved to your workspace stays.`}
      >
        {remove.error ? (
          <Notice error>
            <Trans>The chat couldn’t be deleted. Try again.</Trans>
          </Notice>
        ) : null}
        <div className="flex justify-end gap-2">
          <Button touch onClick={() => setDeleting(false)}>
            <Trans>Cancel</Trans>
          </Button>
          <Button
            touch
            variant="destructive"
            disabled={remove.isPending}
            onClick={() => remove.mutate()}
          >
            <Trans>Delete chat</Trans>
          </Button>
        </div>
      </Dialog>
    </Page>
  );
}
