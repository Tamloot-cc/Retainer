import * as Popover from '@radix-ui/react-popover';
import { ArrowUp, type LucideIcon, Play, Square, UserRound, X } from 'lucide-react';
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
import { cn, PANEL, PLACEMENT } from '../../ui/core.js';
import { Button } from '../../ui/index.js';
import { composing, SUBMIT_SHORTCUT } from '../../ui/keyboard.js';
import { filterOptions } from '../../ui/picker.js';
import { usePageShortcuts } from '../../ui/shortcut-page.js';
import { useRoutines } from '../routines/model.js';
import { canStart, type SkillKind } from './chats-search.js';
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
const SKILL_KINDS = Object.keys(CHAT_SKILLS) as SkillKind[];
const NO_MENTIONS: DraftMention[] = [];

type ComposerOption = {
  value: string;
  label: string;
  detail?: string;
  icon: LucideIcon;
  pick: () => void;
};

export function Composer({
  text,
  onText,
  onSend,
  onStop,
  busy,
  field,
  initialSkill,
  startingChat = false,
}: {
  /** The text box, for a parent that puts a message back to edit. */
  field?: RefObject<HTMLTextAreaElement | null>;
  text: string;
  onText: (text: string) => void;
  onSend: (text: string) => void;
  onStop?: () => void;
  busy: boolean;
  initialSkill?: SkillSelection;
  /** A draft on the chat index, where the chat itself is created on send. */
  startingChat?: boolean;
}) {
  const { session, schema } = useWorkspace();
  const localField = useRef<HTMLTextAreaElement>(null);
  const input = field ?? localField;
  const listId = useId();
  const badgeId = `${listId}-badge`;
  const starterKey = `${initialSkill?.kind ?? ''}:${initialSkill?.object?.name ?? ''}`;
  const [lastStarter, setLastStarter] = useState(starterKey);
  const [selection, setSelection] = useState(initialSkill);
  const [routineSearch, setRoutineSearch] = useState('');
  const [open, setOpen] = useState(false);
  const [caret, setCaret] = useState(0);
  const [draftMentions, setDraftMentions] = useState<{ text: string; items: DraftMention[] }>();
  const pendingCaret = useRef<number | null>(null);
  const mentions = draftMentions?.text === text ? draftMentions.items : NO_MENTIONS;
  const [dismissedMention, setDismissedMention] = useState<number>();
  // A different starter changes the skill, while the draft and its selected contacts stay together.
  if (lastStarter !== starterKey) {
    setLastStarter(starterKey);
    setSelection(initialSkill);
  }
  const [active, setActive] = useState(0);
  const available = SKILL_KINDS.filter((kind) => canStart(kind, session));
  const skill = selection && available.includes(selection.kind) ? selection : undefined;
  const selected = skill && CHAT_SKILLS[skill.kind];
  const binding = schema.workspaceBindings?.current?.contact;
  const choosingRoutine = skill?.kind === 'run_routine' && !skill.routine;
  const badgeDetail = skill?.object?.label ?? skill?.routine?.name;
  const badge = badgeDetail ? `${selected?.label} · ${badgeDetail}` : selected?.label;
  const placeholder = choosingRoutine
    ? 'Find a routine…'
    : skill?.object
      ? `Describe a view of ${skill.object.label}…`
      : (selected?.placeholder ?? 'Ask the agent…');
  const contactQuery =
    binding && !choosingRoutine ? mentionQuery(text, caret, mentions) : undefined;
  const choosingSkill = !skill && available.length > 0 && /^\/[a-z-]*$/i.test(text);
  const picker =
    open && !busy
      ? choosingRoutine
        ? 'Routines'
        : contactQuery && contactQuery.start !== dismissedMention
          ? 'Contacts'
          : choosingSkill
            ? 'Skills'
            : undefined
      : undefined;
  const contacts = useMentionContacts(
    binding,
    picker === 'Contacts' ? contactQuery?.query : undefined,
  );
  const routines = useRoutines(picker === 'Routines');
  let options: ComposerOption[] = [];
  let empty = 'No matching skills';
  if (picker === 'Skills') {
    options = available
      .filter((kind) => `${CHAT_SKILLS[kind].command}s`.startsWith(text.toLowerCase()))
      .map((kind) => {
        const { command, description, icon } = CHAT_SKILLS[kind];
        return {
          value: kind,
          label: command,
          detail: description,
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
  } else if (picker === 'Routines') {
    options = filterOptions(
      (routines.data?.routines ?? [])
        .filter(
          (routine) =>
            routine.status === 'active' && routine.activeVersion?.manifest.when.kind === 'manual',
        )
        .map((routine) => ({
          value: routine.id,
          label: routine.name,
          detail: routine.description,
          icon: Play,
          pick: () => {
            setSelection({ kind: 'run_routine', routine: { id: routine.id, name: routine.name } });
            setOpen(false);
            pendingCaret.current = caret;
            input.current?.focus();
          },
        })),
      routineSearch,
    );
    empty = routines.isPending
      ? 'Loading routines…'
      : routines.isError
        ? 'Couldn’t load routines'
        : 'No matching manual routines';
  }
  const current = Math.min(active, options.length - 1);
  const ActiveIcon = selected?.icon;
  const selecting = options.length > 0 || (picker === 'Contacts' && contacts.loading);
  const canSend = !!text.trim() && !busy && !selecting && !choosingRoutine;

  usePageShortcuts(
    busy
      ? undefined
      : {
          label: 'Chat',
          entries: [
            ['Send message', SEND_KEYS],
            ['Insert line break', 'Shift+Enter'],
          ],
        },
  );

  useLayoutEffect(() => {
    if (pendingCaret.current === null || choosingRoutine) return;
    input.current?.setSelectionRange(pendingCaret.current, pendingCaret.current);
    pendingCaret.current = null;
  });

  function replaceDraft(next: string, nextCaret: number, items: DraftMention[]) {
    setDraftMentions({ text: next, items });
    setCaret(nextCaret);
    pendingCaret.current = nextCaret;
    onText(next);
    input.current?.focus();
  }

  function pickSkill(
    kind: SkillKind,
    rest = '',
    position = rest.length,
    items: DraftMention[] = [],
  ) {
    setSelection({ kind });
    setOpen(kind === 'run_routine');
    setRoutineSearch('');
    setActive(0);
    replaceDraft(rest, position, items);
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
    if (choosingRoutine) {
      setRoutineSearch(next);
      return;
    }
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
    setDraftMentions({ text: next, items });
    onText(next);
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
      setSelection(undefined);
      setDraftMentions(undefined);
      setDismissedMention(undefined);
      setCaret(0);
      onText('');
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
                aria-label={`Remove ${badge} skill`}
                onClick={() => {
                  setSelection(undefined);
                  if (choosingRoutine) pendingCaret.current = caret;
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
            aria-label="Message"
            aria-describedby={badge ? badgeId : undefined}
            aria-autocomplete={picker ? 'list' : undefined}
            aria-controls={picker ? listId : undefined}
            aria-activedescendant={current >= 0 ? `${listId}-${current}` : undefined}
            value={choosingRoutine ? routineSearch : text}
            rows={1}
            placeholder={placeholder}
            onChange={(e) => changeText(e.target.value, e.target.selectionStart)}
            onSelect={(e) => {
              if (choosingRoutine) return;
              const field = e.currentTarget;
              const position =
                field.selectionStart === field.selectionEnd ? field.selectionStart : 0;
              moveCaret(position, text, mentions);
            }}
            onFocus={() => setOpen(true)}
            onBlur={() => setOpen(false)}
            onKeyDown={key}
            dir="auto"
            className="max-h-48 min-h-11 w-full resize-none bg-transparent px-3.5 pt-3 pb-1 text-sm outline-none [field-sizing:content] placeholder:text-muted-foreground"
          />
          <div className="flex items-center gap-2 px-2 pb-2">
            {choosingRoutine ? (
              <span className="ps-1.5 text-xs text-muted-foreground">
                Choose a routine to continue
              </span>
            ) : (
              <span className="hidden ps-1.5 text-xs text-muted-foreground/80 md:inline">
                {available.length && !skill
                  ? binding
                    ? 'Type / for skills or @ for contacts · '
                    : 'Type / for skills · '
                  : binding
                    ? 'Type @ for contacts · '
                    : ''}
                Shift+Enter for a new line
              </span>
            )}
            {busy && onStop ? (
              <Button
                variant="outline"
                size="icon"
                className="ms-auto rounded-full"
                aria-label="Stop"
                title="Stop"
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
                aria-label="Send"
                tooltip="Send message"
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
          aria-label={picker}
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
                  <span className="text-sm font-medium">{label}</span>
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
