import { msg } from '@lingui/core/macro';
import { Trans, useLingui } from '@lingui/react/macro';
import type { Actor, PresentedComment, Session } from '@retainer/shared';
import { MAX_COMMENT_LENGTH, sameActor } from '@retainer/shared';
import { useInfiniteQuery, useQueryClient } from '@tanstack/react-query';
import { Pencil, Trash2 } from 'lucide-react';
import { type KeyboardEvent, useLayoutEffect, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { api, canMutate, useWorkspace } from '../../api/client.js';
import { categoryColor } from '../../ui/colors.js';
import { initials } from '../../ui/identity.js';
import {
  Badge,
  Button,
  Code,
  Dialog,
  EntryLoading,
  EntryTime,
  LoadMore,
  Notice,
  PropertyEditor,
  Row,
  Stack,
  Textarea,
} from '../../ui/index.js';
import {
  DISMISS_SHORTCUT,
  matchesModifier,
  SAVE_OR_SUBMIT_SHORTCUT,
  SUBMIT_SHORTCUT,
} from '../../ui/keyboard.js';
import { useDraft } from '../draft.js';
import { byCursor, QueryError } from '../state.js';
import { AgentLine, useAgentView } from '../view.js';
import { recordWriteFailure } from './words.js';

/** Near the limit, the box says how much is left. */
const SHOW_LENGTH_FROM = 9_000;

/** Who may change a comment (4.1). Only `user` actors write, so an agent's session may do neither. */
export function commentPermissions(comment: Pick<PresentedComment, 'author'>, session: Session) {
  const writes = canMutate(session);
  const author = sameActor(comment.author, session.actor);
  return {
    edit: writes && author,
    delete: (writes && author) || canMutate(session, 'admin'),
  };
}

/**
 * Oldest first, as a conversation reads. The API pages newest first, so each
 * earlier page goes above what is shown.
 */
export const conversationOrder = (pages: { items: PresentedComment[] }[]) =>
  pages.flatMap((p) => p.items).reverse();

const lengthProblem = (body: string) => body.length > MAX_COMMENT_LENGTH;

export const authorName = (author: Actor) => author.name || author.id;

/** A record's comments and, for people who may write, the box to add one. */
export function CommentsPanel({ recordId }: { recordId: string }) {
  const { t, i18n } = useLingui();
  const { session, schema } = useWorkspace();
  // The schema says how agents reach comments, as the Schema page shows it.
  const builtIn = schema.builtIns.find((b) => b.name === 'comment');
  const paths = (names: string[]) => names.map((name) => name.replace(':id', recordId));
  const queryKey = [session.workspace.id, 'comments', recordId];
  const comments = useInfiniteQuery({
    queryKey,
    queryFn: ({ signal, pageParam }) => api.listComments(recordId, { cursor: pageParam, signal }),
    ...byCursor,
  });
  const items = conversationOrder(comments.data?.pages ?? []);
  const writable = canMutate(session);
  const thread = useRef<HTMLElement>(null);
  const following = useRef(true);
  const earlier = useRef<{ row: HTMLElement; offset: number } | null>(null);
  const newest = items.at(-1)?.id;
  const oldest = items[0]?.id;
  function follow() {
    following.current = true;
    if (thread.current) thread.current.scrollTop = thread.current.scrollHeight;
  }
  // Keep the old first message in place when earlier pages arrive.
  // biome-ignore lint/correctness/useExhaustiveDependencies: measure only when the ends change
  useLayoutEffect(() => {
    const el = thread.current;
    if (!el) return;
    const anchor = earlier.current;
    if (anchor && el.contains(anchor.row)) {
      el.scrollTop += anchor.row.offsetTop - anchor.offset;
      earlier.current = null;
    } else if (following.current) el.scrollTop = el.scrollHeight;
  }, [oldest, newest]);
  useLayoutEffect(() => {
    const el = thread.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const resize = new ResizeObserver(() => {
      if (following.current) el.scrollTop = el.scrollHeight;
    });
    resize.observe(el);
    return () => resize.disconnect();
  }, []);
  return (
    <>
      <section
        ref={thread}
        aria-label={t`Comment thread`}
        // biome-ignore lint/a11y/noNoninteractiveTabindex: allow keyboard scrolling
        tabIndex={0}
        className="relative flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto py-3 [overflow-anchor:none] [scrollbar-width:thin] focus-visible:outline-ring [&>*]:shrink-0"
        onScroll={(e) => {
          const el = e.currentTarget;
          following.current = el.scrollHeight - el.clientHeight - el.scrollTop < 24;
        }}
      >
        {builtIn ? (
          <AgentLine read={paths(builtIn.readWith)} write={paths(builtIn.writeWith)} />
        ) : null}
        {comments.error ? (
          <QueryError
            error={comments.error}
            title={t`Couldn’t load comments`}
            retry={() => void comments.refetch()}
            retrying={comments.isFetching}
          />
        ) : null}
        {comments.isPending ? <EntryLoading label={t`Loading comments…`} /> : null}
        {comments.hasNextPage ? (
          <LoadMore
            loading={comments.isFetchingNextPage}
            onClick={() => {
              const row = thread.current?.querySelector<HTMLElement>('ol > li');
              if (row) earlier.current = { row, offset: row.offsetTop };
              void comments.fetchNextPage();
            }}
          >
            <Trans>Load earlier comments</Trans>
          </LoadMore>
        ) : null}
        {comments.data && !items.length ? (
          <div className="my-auto text-center text-sm text-muted-foreground">
            <Trans>No comments yet</Trans>
          </div>
        ) : null}
        {items.length ? (
          <ol aria-label={t`Comments`} className="flex flex-col gap-4">
            {items.map((c) => (
              <CommentRow key={c.id} comment={c} />
            ))}
          </ol>
        ) : null}
      </section>
      {writable ? <CommentBox recordId={recordId} onPosted={follow} /> : null}
    </>
  );
}

function CommentRow({ comment }: { comment: PresentedComment }) {
  const { t, i18n } = useLingui();
  const { session } = useWorkspace(),
    client = useQueryClient(),
    agentView = useAgentView();
  const allowed = commentPermissions(comment, session);
  const [editing, setEditing] = useState(false),
    [confirm, setConfirm] = useState(false),
    [busy, setBusy] = useState(false),
    [error, setError] = useState('');
  const editButton = useRef<HTMLButtonElement>(null);
  const deleteButton = useRef<HTMLButtonElement>(null);
  async function remove() {
    setBusy(true);
    setError('');
    try {
      await api.deleteComment(comment.id);
      setConfirm(false);
      await refreshComments(client, session.workspace.id, comment.record);
    } catch (e) {
      setError(i18n._(recordWriteFailure(e, msg`Couldn’t delete. Try again.`)));
    } finally {
      setBusy(false);
    }
  }
  const mine = sameActor(comment.author, session.actor);
  return (
    <li className="group/comment flex min-w-0 items-start gap-3">
      <span
        aria-hidden
        data-color={categoryColor(`actor:${comment.author.type}:${comment.author.id}`)}
        className="category-tag mt-0.5 inline-flex size-8 shrink-0 items-center justify-center rounded-full text-xs font-semibold"
      >
        {initials(authorName(comment.author))}
      </span>
      <div className="min-w-0 flex-1">
        <div className="flex min-h-6 min-w-0 flex-wrap items-center gap-x-2 text-xs text-muted-foreground">
          <bdi className="text-sm font-medium text-foreground [overflow-wrap:anywhere]">
            {mine ? t`You` : authorName(comment.author)}
          </bdi>
          <EntryTime at={comment.createdAt} />
          {comment.editedAt ? (
            <span>
              <Trans>edited</Trans>
            </span>
          ) : null}
          {!editing && (allowed.edit || allowed.delete) ? (
            <span className="ms-auto inline-flex items-center [@media(hover:hover)]:opacity-0 group-hover/comment:opacity-100 focus-within:opacity-100 pointer-coarse:-my-2.5 pointer-coarse:[&_button]:size-11">
              {allowed.edit ? (
                <Button
                  variant="ghost"
                  size="iconSmall"
                  ref={editButton}
                  aria-label={t`Edit comment`}
                  title={t`Edit`}
                  onClick={() => setEditing(true)}
                >
                  <Pencil size={13} />
                </Button>
              ) : null}
              {allowed.delete ? (
                <Button
                  variant="ghost"
                  size="iconSmall"
                  ref={deleteButton}
                  aria-label={t`Delete comment`}
                  title={t`Delete`}
                  onClick={() => setConfirm(true)}
                >
                  <Trash2 size={13} />
                </Button>
              ) : null}
            </span>
          ) : null}
        </div>
        {agentView ? (
          <Row>
            <Code>{comment.id}</Code>
            <Code>{`${comment.author.type}:${comment.author.id}`}</Code>
          </Row>
        ) : null}
        {editing ? (
          <EditComment
            comment={comment}
            onDone={() => {
              flushSync(() => setEditing(false));
              if (document.activeElement === document.body)
                editButton.current?.focus({ preventScroll: true });
            }}
          />
        ) : (
          <p
            dir="auto"
            className="m-0 w-fit max-w-full whitespace-pre-wrap text-sm leading-relaxed [overflow-wrap:anywhere]"
          >
            {comment.body}
          </p>
        )}
        <Dialog
          open={confirm}
          onOpenChange={(open) => {
            if (!busy) setConfirm(open);
          }}
          closeDisabled={busy}
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            deleteButton.current?.focus({ preventScroll: true });
          }}
          title={t`Delete this comment?`}
          description={t`It disappears for everyone on the team. This can't be undone here.`}
        >
          <Stack>
            {error ? <Notice error>{error}</Notice> : null}
            <Row>
              <Button variant="destructive" disabled={busy} onClick={() => void remove()}>
                <Trans>Delete comment</Trans>
              </Button>
              <Button variant="ghost" disabled={busy} onClick={() => setConfirm(false)}>
                <Trans>Keep it</Trans>
              </Button>
            </Row>
          </Stack>
        </Dialog>
      </div>
    </li>
  );
}

/**
 * Editing a comment in place. ⌘/Ctrl+Enter saves; Escape puts it back. A
 * click elsewhere leaves it open, so text isn't lost by reaching for a tab.
 */
function EditComment({ comment, onDone }: { comment: PresentedComment; onDone: () => void }) {
  const { t, i18n } = useLingui();
  const { session } = useWorkspace(),
    client = useQueryClient();
  const [body, setBody] = useState(comment.body),
    [busy, setBusy] = useState(false),
    [error, setError] = useState('');
  const empty = !body.trim();
  async function save() {
    if (busy || empty || lengthProblem(body)) return;
    setBusy(true);
    setError('');
    try {
      await api.editComment(comment.id, { body });
      // The count is the same, so the record need not be read again.
      await Promise.all([
        client.invalidateQueries({ queryKey: [session.workspace.id, 'comments', comment.record] }),
        client.invalidateQueries({
          queryKey: [session.workspace.id, 'timeline', comment.record, 'activity'],
        }),
      ]);
      onDone();
    } catch (e) {
      setError(i18n._(recordWriteFailure(e)));
      setBusy(false);
    }
  }
  return (
    <PropertyEditor
      busy={busy}
      onSave={() => void save()}
      onCancel={() => {
        if (!busy) onDone();
      }}
      onOutside={() => {}}
      footer={
        <>
          <Button
            size="small"
            variant="ghost"
            disabled={busy}
            shortcut={DISMISS_SHORTCUT}
            onClick={onDone}
          >
            <Trans>Cancel</Trans>
          </Button>
          <Button
            type="submit"
            size="small"
            variant="primary"
            disabled={busy || empty || lengthProblem(body)}
            shortcut={SAVE_OR_SUBMIT_SHORTCUT}
          >
            {busy ? t`Saving…` : t`Save`}
          </Button>
        </>
      }
    >
      {error ? <Notice error>{error}</Notice> : null}
      <Textarea
        prose
        aria-label={t`Edit comment`}
        dir="auto"
        value={body}
        onChange={(e) => setBody(e.target.value)}
      />
    </PropertyEditor>
  );
}

/** The box at the bottom of the list. Enter adds a line; ⌘/Ctrl+Enter posts. */
function CommentBox({ recordId, onPosted }: { recordId: string; onPosted: () => void }) {
  const { t, i18n } = useLingui();
  const { session } = useWorkspace(),
    client = useQueryClient();
  const { draft, write, clear } = useDraft<string>('comment', recordId);
  const body = draft?.value ?? '';
  const [busy, setBusy] = useState(false),
    [error, setError] = useState('');
  const empty = !body.trim();
  const tooLong = lengthProblem(body);
  async function post() {
    if (busy || !draft || empty || tooLong) return;
    setBusy(true);
    setError('');
    try {
      // An unchanged retry uses the same idempotency key even after remounting.
      await api.addComment(recordId, { body: draft.value }, draft.revision);
      clear(draft.revision);
      onPosted();
      await refreshComments(client, session.workspace.id, recordId);
    } catch (_e) {
      setError(t`Couldn’t post your comment. Try again.`);
    } finally {
      setBusy(false);
    }
  }
  function onKeyDown(e: KeyboardEvent<HTMLTextAreaElement>) {
    if (matchesModifier(e.nativeEvent, 'Enter')) {
      e.preventDefault();
      void post();
    }
  }
  return (
    <div className="shrink-0 pt-2">
      {error ? <Notice error>{error}</Notice> : null}
      {body.length >= SHOW_LENGTH_FROM ? (
        <Badge tone={tooLong ? 'error' : 'quiet'}>
          {body.length.toLocaleString()} / {MAX_COMMENT_LENGTH.toLocaleString()}
        </Badge>
      ) : null}
      <div className="flex items-end gap-2 rounded-xl border border-input bg-background p-1.5 focus-within:border-ring">
        <textarea
          className="min-h-8 min-w-0 flex-1 resize-none bg-transparent px-2 py-1.5 text-sm outline-none placeholder:text-muted-foreground [field-sizing:content] max-h-[min(10rem,20dvh)] pointer-coarse:min-h-11 pointer-coarse:py-2.5 pointer-coarse:text-base"
          aria-label={t`Add a comment`}
          dir="auto"
          rows={1}
          placeholder={t`Add a team note…`}
          value={body}
          onChange={(e) => write(e.target.value)}
          onKeyDown={onKeyDown}
        />
        <Button
          className="rounded-lg"
          variant="primary"
          aria-label={t`Post comment`}
          touch
          disabled={busy || empty || tooLong}
          shortcut={SUBMIT_SHORTCUT}
          onClick={() => void post()}
        >
          {busy ? t`Posting…` : t`Post`}
        </Button>
      </div>
    </div>
  );
}

/** Refresh the conversation and record metadata. */
function refreshComments(
  client: ReturnType<typeof useQueryClient>,
  workspaceId: string,
  recordId: string,
) {
  return Promise.all([
    client.invalidateQueries({ queryKey: [workspaceId, 'comments', recordId] }),
    client.invalidateQueries({ queryKey: [workspaceId, 'timeline', recordId, 'activity'] }),
    client.invalidateQueries({ queryKey: [workspaceId, 'record'] }),
  ]);
}
