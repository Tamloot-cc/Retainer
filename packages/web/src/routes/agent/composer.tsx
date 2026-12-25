import { Trans, useLingui } from '@lingui/react/macro';
import * as Popover from '@radix-ui/react-popover';
import { ArrowUp, type LucideIcon, Square, UserRound, X } from 'lucide-react';
import {
  type FormEvent,
  type KeyboardEvent,
  type RefObject,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
import { useWorkspace } from '../../api/client.js';
import { useDisplay } from '../../locales/format.js';
import { cn, PANEL, PLACEMENT } from '../../ui/core.js';
import { textDirection } from '../../ui/direction.js';
import { Button } from '../../ui/index.js';
import { composing, SUBMIT_SHORTCUT } from '../../ui/keyboard.js';
import { usePageShortcuts } from '../../ui/shortcut-page.js';
import { canStart, type StarterKind } from './chats-search.js';
import {
  type DraftMention,
  type MentionQuery,
  mentionQuery,
  messageWithMentions,
  updateMentions,
  useMentionContacts,
} from './mentions.js';
import { CHAT_SKILLS, type SkillSelection, skillMessage } from './skills.js';

const SEND_KEYS = `Enter or ${SUBMIT_SHORTCUT}`;
const SKILL_KINDS = Object.keys(CHAT_SKILLS) as StarterKind[];
const NO_MENTIONS: DraftMention[] = [];

type ComposerOption = {
  value: string;
  label: string;
  detail?: string;
  icon: LucideIcon;
  pick: () => void;
};

export type ChatDraft = { text: string; mentions: DraftMention[]; skill?: SkillSelection | null };

export function Composer({
  draft,
  onDraft,
  onSend,
  onStop,
  busy,
  field,
  initialSkill,
  startingChat = false,
}: {
  /** The text box, for a parent that puts a message back to edit. */
  field?: RefObject<HTMLTextAreaElement | null>;
  draft?: ChatDraft;
  onDraft: (draft: ChatDraft) => void;
  onSend: (text: string) => void;
  onStop?: () => void;
  busy: boolean;
  initialSkill?: SkillSelection;
  /** A draft on the chat index, where the chat itself is created on send. */
  startingChat?: boolean;
}) {
  const { t, i18n } = useLingui();
  const display = useDisplay();
  const { session, schema } = useWorkspace();
  const localField = useRef<HTMLTextAreaElement>(null);
  const input = field ?? localField;
  const listId = useId();
  const badgeId = `${listId}-badge`;
  const text = draft?.text ?? '';
  const mentions = draft?.mentions ?? NO_MENTIONS;
  const selection = draft?.skill === undefined ? initialSkill : draft.skill;
  const [open, setOpen] = useState(false);
  const [caret, setCaret] = useState(0);
  const pendingCaret = useRef<number | null>(null);
  const [dismissedMention, setDismissedMention] = useState<number>();
  const [active, setActive] = useState(0);
  const available = SKILL_KINDS.filter((kind) => canStart(kind, session));
  const skill = selection && available.includes(selection.kind) ? selection : undefined;
  const selected = skill && CHAT_SKILLS[skill.kind];
  const binding = schema.workspaceBindings?.current?.contact;
  const badgeDetail = skill?.object?.label;
  const selectedLabel = selected ? i18n._(selected.label) : undefined;
  const badge = badgeDetail ? `${selectedLabel} · ${display(badgeDetail)}` : selectedLabel;
  const placeholder = skill?.object
    ? t`Describe a view of ${display(skill.object.label)}…`
    : selected
      ? i18n._(selected.placeholder)
      : t`Ask the agent…`;
  const contactQuery = binding ? mentionQuery(text, caret, mentions) : undefined;
  const choosingSkill = !skill && available.length > 0 && /^\/[a-z-]*$/i.test(text);
  const picker =
    open && !busy
      ? contactQuery && contactQuery.start !== dismissedMention
        ? 'Contacts'
        : choosingSkill
          ? 'Skills'
          : undefined
      : undefined;
  const contacts = useMentionContacts(
    binding,
    picker === 'Contacts' ? contactQuery?.query : undefined,
  );
  let options: ComposerOption[] = [];
  let empty = t`No matching skills`;
  if (picker === 'Skills') {
    options = available
      .filter((kind) => `${CHAT_SKILLS[kind].command}s`.startsWith(text.toLowerCase()))
      .map((kind) => {
        const { command, description, icon } = CHAT_SKILLS[kind];
        return {
          value: kind,
          label: command,
          detail: i18n._(description),
          icon,
          pick: () => pickSkill(kind),
        };
      });
  } else if (picker === 'Contacts' && contactQuery) {
    options = contacts.items.map((contact) => ({
      ...contact,
      value: contact.id,
      icon: UserRound,
      pick: () => pickContact(contactQuery, contact),
    }));
    empty = contacts.empty;
  }
  const current = Math.min(active, options.length - 1);
  const ActiveIcon = selected?.icon;
  const selecting = options.length > 0 || (picker === 'Contacts' && contacts.loading);
  const canSend = !!text.trim() && !busy && !selecting;

  usePageShortcuts(
    busy
      ? undefined
      : {
          label: t`Chat`,
          entries: [
            [t`Send message`, SEND_KEYS],
            [t`Insert line break`, 'Shift+Enter'],
          ],
        },
  );

  useLayoutEffect(() => {
    if (pendingCaret.current === null) return;
    input.current?.setSelectionRange(pendingCaret.current, pendingCaret.current);
    pendingCaret.current = null;
  });

  function replaceDraft(
    next: string,
    nextCaret: number,
    items: DraftMention[],
    nextSkill = selection,
  ) {
    setCaret(nextCaret);
    pendingCaret.current = nextCaret;
    onDraft({ text: next, mentions: items, skill: nextSkill });
    input.current?.focus();
  }

  function pickSkill(
    kind: StarterKind,
    rest = '',
    position = rest.length,
    items: DraftMention[] = [],
  ) {
    setOpen(false);
    setActive(0);
    replaceDraft(rest, position, items, { kind });
  }

  function pickContact(range: MentionQuery, contact: { id: string; label: string }) {
    const label = `@${contact.label}`;
    const end = range.start + label.length;
    const suffix = text.slice(range.end);
    const nextCaret = end + (suffix.startsWith(' ') || !suffix ? 1 : 0);
    const next = text.slice(0, range.start) + label + (suffix ? '' : ' ') + suffix;
    const items = updateMentions(mentions, text, next, nextCaret);
    replaceDraft(next, nextCaret, [...items, { id: contact.id, start: range.start, end }]);
  }

  /** A dismissed contact picker stays closed until the caret leaves that mention. */
  function moveCaret(position: number, draft: string, items: readonly DraftMention[]) {
    setCaret(position);
    if (mentionQuery(draft, position, items)?.start !== dismissedMention) {
      setDismissedMention(undefined);
    }
  }

  function changeText(next: string, nextCaret: number) {
    setOpen(true);
    setActive(0);
    const items = updateMentions(mentions, text, next, nextCaret);
    moveCaret(nextCaret, next, items);
    // A command also works in the plural: "/views ".
    const command = skill || busy ? null : /^(\/[a-z-]+?)s?\s+/i.exec(next);
    const typed = command?.[1]?.toLowerCase();
    const kind = available.find((kind) => CHAT_SKILLS[kind].command === typed);
    if (command && kind) {
      const { length } = command[0];
      const rest = next.slice(length);
      const position = Math.max(0, nextCaret - length);
      return pickSkill(kind, rest, position, updateMentions(items, next, rest, 0));
    }
    onDraft({ text: next, mentions: items, skill: selection });
  }

  function move(index: number) {
    setActive(index);
    document.getElementById(`${listId}-${index}`)?.scrollIntoView?.({ block: 'nearest' });
  }

  function dismissPicker() {
    if (picker === 'Contacts') setDismissedMention(contactQuery?.start);
    else setOpen(false);
  }

  function key(e: KeyboardEvent<HTMLTextAreaElement>) {
    // Enter can confirm an IME composition, including Safari's late key event.
    if (e.defaultPrevented || composing(e.nativeEvent)) return;
    if (picker) {
      if (e.key === 'Escape') {
        e.preventDefault();
        dismissPicker();
        return;
      }
      if (options.length && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
        e.preventDefault();
        move((current + options.length + (e.key === 'ArrowDown' ? 1 : -1)) % options.length);
        return;
      }
    }
    if (e.key !== 'Enter' || e.shiftKey || e.altKey || (e.metaKey && e.ctrlKey)) return;
    e.preventDefault();
    if (e.repeat) return;
    const match = options[current];
    if (match) match.pick();
    else e.currentTarget.form?.requestSubmit();
  }

  function send(e: FormEvent) {
    e.preventDefault();
    if (!canSend) return;
    const request = messageWithMentions(text, mentions);
    onSend(skill ? skillMessage(skill, request) : request);
    // Starting a chat can fail before its first message is handed off.
    if (!startingChat) {
      setDismissedMention(undefined);
      setCaret(0);
    }
  }

  return (
    <Popover.Root open={!!picker} onOpenChange={(next) => !next && setOpen(false)}>
      <Popover.Anchor asChild>
        <form
          onSubmit={send}
          className="flex flex-col rounded-2xl border border-border bg-background shadow-xs transition-colors focus-within:border-ring focus-within:ring-2 focus-within:ring-ring/30"
        >
          {badge && ActiveIcon ? (
            <div className="flex px-3 pt-2.5">
              <button
                type="button"
                aria-label={t`Remove ${badge} skill`}
                onClick={() => {
                  onDraft({ text, mentions, skill: null });
                  input.current?.focus();
                }}
                className="inline-flex min-h-7 min-w-0 max-w-full items-center gap-1.5 rounded-md border border-accent/25 bg-accent/10 px-2 text-xs font-medium text-accent transition-colors hover:bg-accent/20 focus-visible:outline-2 focus-visible:outline-ring"
              >
                <ActiveIcon size={13} aria-hidden className="shrink-0" />
                <span id={badgeId} className="truncate">
                  {badge}
                </span>
                <X size={12} aria-hidden className="shrink-0" />
              </button>
            </div>
          ) : null}
          <textarea
            ref={input}
            aria-label={t`Message`}
            aria-describedby={badge ? badgeId : undefined}
            aria-autocomplete={picker ? 'list' : undefined}
            aria-controls={picker ? listId : undefined}
            aria-activedescendant={current >= 0 ? `${listId}-${current}` : undefined}
            value={text}
            rows={1}
            placeholder={placeholder}
            onChange={(e) => changeText(e.target.value, e.target.selectionStart)}
            onSelect={(e) => {
              const field = e.currentTarget;
              const position =
                field.selectionStart === field.selectionEnd ? field.selectionStart : 0;
              moveCaret(position, text, mentions);
            }}
            onFocus={() => setOpen(true)}
            onBlur={() => setOpen(false)}
            onKeyDown={key}
            dir={textDirection(text)}
            className="max-h-48 min-h-11 w-full resize-none bg-transparent px-3.5 pt-3 pb-1 text-sm outline-none [field-sizing:content] placeholder:text-muted-foreground"
          />
          <div className="flex items-center gap-2 px-2 pb-2">
            <span className="hidden ps-1.5 text-xs text-muted-foreground/80 md:inline">
              {available.length && !skill
                ? binding
                  ? t`Type / for skills or @ for contacts · `
                  : t`Type / for skills · `
                : binding
                  ? t`Type @ for contacts · `
                  : ''}
              <Trans>Shift+Enter for a new line</Trans>
            </span>
            {busy && onStop ? (
              <Button
                variant="outline"
                size="icon"
                className="ms-auto rounded-full"
                touch
                aria-label={t`Stop`}
                title={t`Stop`}
                onClick={onStop}
              >
                <Square size={12} className="fill-current" />
              </Button>
            ) : (
              <Button
                type="submit"
                variant="primary"
                size="icon"
                className="ms-auto rounded-full"
                touch
                aria-label={t`Send`}
                tooltip={t`Send message`}
                tooltipSide="top"
                shortcut={canSend ? SEND_KEYS : null}
                disabled={!canSend}
              >
                <ArrowUp size={16} />
              </Button>
            )}
          </div>
        </form>
      </Popover.Anchor>
      <Popover.Portal>
        <Popover.Content
          id={listId}
          data-shortcut-layer=""
          role="listbox"
          aria-label={picker === 'Contacts' ? t`Contacts` : t`Skills`}
          side={startingChat ? 'bottom' : 'top'}
          align="start"
          {...PLACEMENT}
          onEscapeKeyDown={(event) => {
            event.preventDefault();
            if (!event.repeat && !composing(event)) dismissPicker();
          }}
          onOpenAutoFocus={(e) => e.preventDefault()}
          onCloseAutoFocus={(e) => e.preventDefault()}
          onInteractOutside={(e) => {
            if (e.target instanceof Node && input.current?.form?.contains(e.target))
              e.preventDefault();
          }}
          className={cn(
            PANEL,
            'max-h-[var(--radix-popover-content-available-height)] w-80 max-w-[var(--radix-popover-trigger-width)] overflow-y-auto overscroll-contain p-1',
          )}
        >
          {options.map(({ value, label, detail, icon: Icon, pick }, index) => {
            return (
              // biome-ignore lint/a11y/useFocusableInteractive lint/a11y/useKeyWithClickEvents: the composer handles option keys and retains focus through aria-activedescendant.
              <div
                key={value}
                id={`${listId}-${index}`}
                role="option"
                aria-label={detail ? `${label} ${detail}` : label}
                aria-selected={current === index}
                onPointerMove={() => setActive(index)}
                onPointerDown={(e) => e.preventDefault()}
                onClick={pick}
                className="flex min-h-11 cursor-pointer select-none items-center gap-2.5 rounded-md px-2.5 py-1.5 aria-selected:bg-hover"
              >
                <Icon size={16} aria-hidden className="shrink-0 text-muted-foreground" />
                <div className="flex min-w-0 flex-col">
                  <span dir="auto" className="max-w-full self-start text-sm font-medium">
                    {label}
                  </span>
                  {detail && (
                    <span className="line-clamp-2 text-xs text-muted-foreground">{detail}</span>
                  )}
                </div>
              </div>
            );
          })}
          {options.length === 0 && (
            <p role="status" className="px-2.5 py-2 text-sm text-muted-foreground">
              {empty}
            </p>
          )}
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}
