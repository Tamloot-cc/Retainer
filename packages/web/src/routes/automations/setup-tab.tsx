import { Trans, useLingui } from '@lingui/react/macro';
import type { VoiceAgentDetail } from '@retainer/sdk';
import {
  type AutomationChannel,
  type AutomationChannelView,
  type AutomationOverview,
  actionInChannel,
  type JobPlanDetail,
  type JobPlanVersion,
  type VoiceAgentDefinition,
} from '@retainer/shared';
import { useQuery } from '@tanstack/react-query';
import { ChevronLeft, ChevronRight } from 'lucide-react';
import { type ReactNode, useState } from 'react';
import { api, canMutate, useWorkspace } from '../../api/client.js';
import { Badge, Button, Notice, WithHint } from '../../ui/index.js';
import { linkClass } from '../jobs/decision.js';
import { Clamped, Fact, Group, Lines } from '../jobs/how.js';
import { useJobWords } from '../jobs/model.js';
import { type FocusWords, type VersionRow, versionRows } from '../jobs/plain.js';
import { StartRules } from '../jobs/starts.js';
import { AfterCalls } from '../voice-agents/after-calls.js';
import { ListedMembers } from '../voice-agents/listed-members.js';
import { VoiceNumbers } from '../voice-agents/numbers.js';
import { CustomerPreview } from '../voice-agents/preview.js';
import { WebLinks } from '../voice-agents/web-links.js';
import { actionSentences, callLengthText, languageText } from '../voice-agents/words.js';
import {
  type Ability,
  type AbilityPlace,
  abilities,
  abilityNote,
  type NamedObject,
} from './abilities.js';
import { AutomationChangeList } from './change-list.js';
import { channelIcons, channelNames } from './channel.js';
import type { useAutomationChanges } from './manage.js';
import type { SetupSection } from './one.js';

type Changes = ReturnType<typeof useAutomationChanges>;
export type AutomationParts = {
  overview: AutomationOverview;
  /** Its agent, for one that talks with people, and that agent's published version. */
  agent: VoiceAgentDetail | undefined;
  definition: VoiceAgentDefinition | undefined;
  /** Its plan, for one that works on records, and the version it follows. */
  plan: JobPlanDetail | undefined;
  active: JobPlanVersion | undefined;
  focus: FocusWords;
  changes: Changes;
  /** Whether what is shown is current, so it may be changed. */
  editable: boolean;
  refresh: () => Promise<unknown>;
};

/** Everything it is told and allowed, one part at a time: what it does, its channels, its history. */
export function AutomationSetupTab({
  section,
  onSection,
  ...parts
}: AutomationParts & {
  section: SetupSection | undefined;
  onSection: (section: SetupSection | undefined) => void;
}) {
  const { t, i18n } = useLingui();
  const { overview } = parts;
  // One that can talk can be given a number, so Phone is there before it has one.
  const channels: AutomationChannelView[] =
    !overview.agentId || overview.channels.some(({ kind }) => kind === 'phone')
      ? overview.channels
      : [
          ...overview.channels,
          {
            kind: 'phone',
            on: true,
            starts: false,
            answers: false,
            addresses: [],
          },
        ];
  const groups: { title: string; items: { value: SetupSection; label: string }[] }[] = [
    {
      title: t`What it does`,
      items: [
        { value: 'goal', label: t`Goal and instructions` },
        { value: 'starts', label: t`Starts and ends` },
        { value: 'may', label: t`What the agent can do` },
        { value: 'limits', label: t`Limits` },
      ],
    },
    ...(channels.length
      ? [
          {
            title: t`Channels`,
            items: channels.map(({ kind }) => ({
              value: kind,
              label: i18n._(channelNames[kind]),
            })),
          },
        ]
      : []),
    { title: t`History`, items: [{ value: 'changes', label: t`Changes` }] },
  ];
  const known = groups.flatMap(({ items }) => items).some(({ value }) => value === section);
  const current = known && section ? section : 'goal';
  const channel = channels.find(({ kind }) => kind === current);
  // On a phone the list comes first, and a section opens in its place.
  const opened = known && !!section;
  return (
    <div className="grid gap-8 md:grid-cols-[200px_minmax(0,1fr)] md:gap-10">
      <nav
        aria-label={t`Setup`}
        className={`flex-col gap-5 text-sm ${opened ? 'hidden md:flex' : 'flex'}`}
      >
        {groups.map(({ title, items }) => (
          <div key={title} className="flex flex-col gap-0.5">
            <h2 className="px-2.5 pb-1 text-xs font-medium text-muted-foreground">{title}</h2>
            {items.map(({ value, label }) => {
              const own = channels.find(({ kind }) => kind === value);
              const Icon = own ? channelIcons[own.kind] : null;
              return (
                <button
                  key={value}
                  type="button"
                  aria-current={value === current ? 'page' : undefined}
                  onClick={() => onSection(value)}
                  className={`flex min-h-8 items-center gap-2.5 rounded-md px-2.5 text-start focus-visible:outline-2 focus-visible:outline-ring max-md:min-h-11 ${value === current ? 'md:bg-accent/10 md:font-medium md:text-accent' : 'text-secondary-foreground hover:bg-hover'}`}
                >
                  {Icon ? <Icon size={16} aria-hidden className="shrink-0" /> : null}
                  <span className="min-w-0 flex-1">{label}</span>
                  {own ? (
                    <span
                      className={own.on && isSetUp(own) ? 'text-success' : 'text-muted-foreground'}
                    >
                      {!isSetUp(own) ? t`Not set up` : own.on ? t`On` : t`Off`}
                    </span>
                  ) : null}
                  <ChevronRight
                    size={14}
                    aria-hidden
                    className="text-muted-foreground md:hidden rtl:rotate-180"
                  />
                </button>
              );
            })}
          </div>
        ))}
      </nav>
      <div className={`min-w-0 flex-col gap-4 ${opened ? 'flex' : 'hidden md:flex'}`}>
        <button
          type="button"
          onClick={() => onSection(undefined)}
          className="inline-flex min-h-11 w-fit items-center gap-1 text-sm font-medium md:hidden"
        >
          <ChevronLeft size={16} aria-hidden className="rtl:rotate-180" />
          <Trans>Setup</Trans>
        </button>
        {current === 'goal' ? (
          <GoalSection {...parts} />
        ) : current === 'starts' ? (
          <StartsSection {...parts} />
        ) : current === 'may' ? (
          <MaySection {...parts} onSection={onSection} />
        ) : current === 'limits' ? (
          <LimitsSection {...parts} onSection={onSection} />
        ) : current === 'changes' ? (
          <Section title={t`Changes`} hint={t`What changed, and who changed it.`}>
            <AutomationChangeList {...parts} />
          </Section>
        ) : channel ? (
          <ChannelSection key={channel.kind} {...parts} channel={channel} onSection={onSection} />
        ) : null}
      </div>
    </div>
  );
}

function Section({
  title,
  badge,
  hint,
  text,
  actions,
  children,
}: {
  title: string;
  badge?: ReactNode;
  /** What the section holds, behind an info button. */
  hint?: string | undefined;
  /** What to do next, when the section needs something. */
  text?: string | undefined;
  actions?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section aria-label={title} className="flex max-w-[860px] flex-col gap-8">
      <div className="flex flex-wrap items-start justify-between gap-x-6 gap-y-3">
        <div className="min-w-0 flex-[1_1_18rem]">
          <WithHint label={title} hint={hint}>
            <h2 className="flex flex-wrap items-center gap-2 text-base font-semibold">
              {title}
              {badge}
            </h2>
          </WithHint>
          {text ? <p className="text-sm text-muted-foreground">{text}</p> : null}
        </div>
        {actions ? <div className="flex flex-wrap items-center gap-2">{actions}</div> : null}
      </div>
      {children}
    </section>
  );
}

/** The plan's own rows, in words, by what they say. */
function usePlanRows({ active, focus }: AutomationParts) {
  const { i18n } = useLingui();
  const { objects, tools } = useJobWords(!!active);
  const rows = active ? versionRows(active, { objects, tools, focus }, i18n) : [];
  return (...keys: VersionRow['key'][]) => rows.filter(({ key }) => keys.includes(key));
}

function Rows({ rows }: { rows: VersionRow[] }) {
  return rows.map(({ key, label, lines }) => (
    <Fact key={key} label={label}>
      <Lines items={lines} />
    </Fact>
  ));
}

/** A row that is there only when it has something to say. */
function Said({ label, text }: { label: string; text: string | null | undefined }) {
  return text ? (
    <Fact label={label}>
      <p dir="auto" className="whitespace-pre-line wrap-anywhere">
        {text}
      </p>
    </Fact>
  ) : null;
}

function GoalSection({ overview, agent, definition, active }: AutomationParts) {
  const { t, i18n } = useLingui();
  return (
    <Section
      title={t`Goal and instructions`}
      hint={
        overview.channels.length > 1
          ? t`The same in every channel.`
          : t`What it’s for, and how it works.`
      }
    >
      {active ? (
        <Group title={t`Goal`}>
          <Said label={t`In short`} text={active.description} />
          <Fact label={t`Goal`}>
            <Clamped text={active.goal} />
          </Fact>
          <Said label={t`Done when`} text={active.completionCriteria} />
        </Group>
      ) : null}
      {definition ? (
        <Group title={t`Instructions`}>
          <Fact label={t`How it talks and works`}>
            <Clamped text={definition.instructions} />
          </Fact>
          {definition.knowledge ? (
            <Fact label={t`Knows`}>
              <Clamped text={definition.knowledge} />
            </Fact>
          ) : null}
          <Fact label={t`Name`}>
            <bdi>{agent?.agent.name ?? definition.name}</bdi>
          </Fact>
          <Fact label={t`Language`}>{languageText(definition.language, i18n)}</Fact>
        </Group>
      ) : null}
    </Section>
  );
}

function StartsSection(parts: AutomationParts) {
  const { t } = useLingui();
  const { overview, plan, active, definition, focus } = parts;
  const rows = usePlanRows(parts);
  const answers = overview.channels.some((channel) => channel.answers && channel.kind !== 'email');
  return (
    <Section title={t`Starts and ends`} hint={t`What starts it, and when it’s done.`}>
      <Group title={t`Starts`}>
        {plan?.triggers.length ? (
          <Fact label={t`By itself`}>
            <StartRules plan={plan} />
          </Fact>
        ) : null}
        {active?.recordAction ? (
          <Fact label={t`When someone starts it`}>
            {t`From the ${focus.one}’s page, or the button in this automation.`}
          </Fact>
        ) : active && !plan?.triggers.length ? (
          <Fact label={t`When someone starts it`}>
            {t`A person or an agent starts it when it is needed.`}
          </Fact>
        ) : null}
        {definition && answers ? (
          <Fact label={t`When someone gets in touch`}>
            {t`It answers whoever calls or writes, also people it doesn’t follow.`}
          </Fact>
        ) : null}
        <Rows rows={rows('asks')} />
      </Group>
      <Group title={t`Ends`}>
        {active ? (
          <>
            <Rows rows={rows('done', 'stops')} />
            <Fact label={t`At the latest`}>{t`After ${active.limits.maxDays} days`}</Fact>
          </>
        ) : (
          <Fact label={t`When the conversation ends`}>{t`It doesn’t follow up.`}</Fact>
        )}
      </Group>
    </Section>
  );
}

/** The objects and fields an agent's actions name. They are listed for whoever may edit it. */
function useNamedObjects(enabled: boolean): NamedObject[] {
  const { session, schema } = useWorkspace();
  const query = useQuery({
    queryKey: [session.workspace.id, 'automations', 'capabilities'],
    queryFn: ({ signal }) => api.automationCapabilities(signal),
    enabled: enabled && canMutate(session),
    staleTime: 60_000,
    retry: false,
  });
  return (query.data?.voice?.objects ?? []).map((object) => {
    const view = schema.objects.find(({ nameSingular }) => nameSingular === object.name);
    return {
      id: object.id,
      one: view?.labelSingular ?? object.name,
      many: view?.labelPlural ?? object.name,
      name: object.name,
      fields: object.fields.map(({ id, name }) => ({
        id,
        label: view?.fields.find((field) => field.name === name)?.label ?? name,
      })),
    };
  });
}

function MaySection({
  onSection,
  ...parts
}: AutomationParts & { onSection: (section: SetupSection) => void }) {
  const { t, i18n } = useLingui();
  const { overview, agent, definition, active, editable } = parts;
  const { session } = useWorkspace();
  const { objects: jobObjects, tools } = useJobWords(!!active);
  const objects = useNamedObjects(!!definition);
  const rows = usePlanRows(parts);
  const table = definition
    ? abilities(
        {
          definition,
          capabilities: agent?.capabilities ?? [],
          grant: active?.grantCeiling,
          objects,
          jobObjects,
          tools,
        },
        i18n,
      )
    : [];
  const talks = overview.channels.filter(({ kind }) => kind !== 'email');
  return (
    <Section
      title={t`What the agent can do`}
      hint={
        definition
          ? t`The same wherever it works, except where noted.`
          : t`What it can do on its own.`
      }
    >
      {table.length ? (
        <AbilityList
          abilities={table}
          places={[
            ...talks.map(({ kind }) => ({ place: kind, label: i18n._(channelNames[kind]) })),
            ...(active ? [{ place: 'work' as const, label: t`between conversations` }] : []),
          ]}
        />
      ) : null}
      {active ? (
        <Group title={definition ? t`Between conversations` : t`On its own`}>
          <Rows rows={rows('records', 'messages', 'calendar', 'pages', 'uses', 'acts')} />
        </Group>
      ) : null}
      {agent && definition ? (
        <ListedMembers
          id={agent.agent.id}
          definition={definition}
          data={agent}
          editable={editable && canMutate(session)}
        />
      ) : null}
      <p className="text-sm text-muted-foreground">
        <Trans>How much it may do is in</Trans>{' '}
        <button type="button" className={linkClass} onClick={() => onSection('limits')}>
          <Trans>Limits</Trans>
        </button>
      </p>
    </Section>
  );
}

/** One list, whatever the channel. A row says so only when the agent cannot do it everywhere. */
function AbilityList({
  abilities,
  places,
}: {
  abilities: Ability[];
  places: { place: AbilityPlace; label: string }[];
}) {
  const { t, i18n } = useLingui();
  return (
    // biome-ignore lint/a11y/noRedundantRoles: Safari drops the list role from an unstyled ul
    <ul role="list" aria-label={t`What the agent can do`} className="text-sm">
      {abilities.map((ability) => {
        const note = abilityNote(ability, places, i18n);
        return (
          <li key={ability.key} className="flex flex-col gap-0.5 border-b border-border py-2.5">
            <span dir="auto" className="font-medium wrap-anywhere">
              {ability.label}
            </span>
            {note ? <span className="text-muted-foreground">{note}</span> : null}
          </li>
        );
      })}
    </ul>
  );
}

function LimitsSection({
  onSection,
  ...parts
}: AutomationParts & { onSection: (section: SetupSection) => void }) {
  const { t, i18n } = useLingui();
  const { definition, active } = parts;
  const rows = usePlanRows(parts);
  return (
    <Section title={t`Limits`} hint={t`How far it may go.`}>
      <Group title={t`Always enforced`} hint={t`These hold whatever its instructions say.`}>
        <Rows rows={rows('limits', 'pace', 'stops')} />
        {definition ? (
          <Fact label={t`Longest call`}>{callLengthText(definition.voice.maxSeconds, i18n)}</Fact>
        ) : null}
      </Group>
      {active || definition ? (
        <Group
          title={t`In its instructions`}
          hint={t`Its instructions can ask for more, like hours to write in. It follows those with its own judgment.`}
        >
          <p className="text-sm text-muted-foreground">
            <button type="button" className={linkClass} onClick={() => onSection('goal')}>
              <Trans>Goal and instructions</Trans>
            </button>
          </p>
        </Group>
      ) : null}
    </Section>
  );
}

/** It can reach people this way, or be reached. */
const isSetUp = ({ starts, answers }: AutomationChannelView) => starts || answers;

function ChannelSection({
  channel,
  onSection,
  ...parts
}: AutomationParts & {
  channel: AutomationChannelView;
  onSection: (section: SetupSection) => void;
}) {
  const { t, i18n } = useLingui();
  const { overview, definition, changes, editable } = parts;
  const [trying, setTrying] = useState(false);
  const { session } = useWorkspace();
  const { kind, on } = channel;
  const name = i18n._(channelNames[kind]);
  const toggle = changes.controls.find(
    ({ action, component }) =>
      component.kind === 'channel' &&
      component.channel === kind &&
      action === (on ? 'turn_off' : 'turn_on'),
  );
  const texts: Record<AutomationChannel, string> = {
    email: t`It writes, and answers when people reply.`,
    whatsapp: channel.answers
      ? channel.starts
        ? t`It answers messages, and writes first with templates WhatsApp approved.`
        : t`It answers messages.`
      : t`It writes first, with templates WhatsApp approved.`,
    phone: channel.answers
      ? channel.starts
        ? t`It answers calls, and calls people.`
        : t`It answers calls.`
      : t`It calls people.`,
  };
  const needsNumber = kind === 'phone' && !isSetUp(channel);
  const canTry = kind !== 'email' && !!definition && !!overview.agentId && canMutate(session);
  return (
    <Section
      title={name}
      badge={
        <Badge tone={on && isSetUp(channel) ? 'success' : undefined}>
          {!isSetUp(channel) ? t`Not set up` : on ? t`On` : t`Off`}
        </Badge>
      }
      hint={needsNumber ? undefined : texts[kind]}
      text={needsNumber ? t`Give it a phone number or a web link.` : undefined}
      actions={
        <>
          {toggle && editable && isSetUp(channel) ? (
            <Button
              touch
              variant={on ? 'ghost' : 'primary'}
              disabled={changes.pending}
              onClick={() => changes.apply(toggle)}
            >
              {on ? t`Turn off` : t`Turn on`}
            </Button>
          ) : null}
          {canTry ? (
            <Button touch aria-expanded={trying} onClick={() => setTrying(!trying)}>
              {trying ? t`Close` : kind === 'phone' ? t`Test call` : t`Try a chat`}
            </Button>
          ) : null}
        </>
      }
    >
      {on ? null : (
        <Notice announce={false}>
          {kind === 'phone'
            ? t`It doesn’t call, and callers hear that the line is unavailable.`
            : kind === 'whatsapp'
              ? t`It writes to nobody here, and messages get no answer.`
              : t`It sends nothing. Replies still arrive, so it knows about them when you turn this on.`}
        </Notice>
      )}
      {trying && definition && overview.agentId ? (
        <CustomerPreview id={overview.agentId} definition={definition} />
      ) : null}
      {kind === 'email' ? (
        <EmailFacts {...parts} channel={channel} onSection={onSection} />
      ) : kind === 'whatsapp' ? (
        <WhatsAppFacts {...parts} channel={channel} onSection={onSection} />
      ) : (
        <PhoneFacts {...parts} channel={channel} onSection={onSection} />
      )}
    </Section>
  );
}

type ChannelFacts = AutomationParts & {
  channel: AutomationChannelView;
  onSection: (section: SetupSection) => void;
};

function Addresses({ list }: { list: string[] }) {
  return (
    <ul className="flex flex-col gap-1">
      {list.map((address) => (
        <li key={address}>
          <bdi dir="ltr">{address}</bdi>
        </li>
      ))}
    </ul>
  );
}

function EmailFacts({ channel, onSection, ...parts }: ChannelFacts) {
  const { t } = useLingui();
  const { active } = parts;
  // Calls and WhatsApp have sections of their own.
  const rows = usePlanRows({
    ...parts,
    active: active && {
      ...active,
      grantCeiling: { ...active.grantCeiling, calls: undefined, messages: undefined },
      access: active.access?.filter(({ kind }) => !kind.startsWith('whatsapp')),
    },
  });
  return (
    <>
      <Group title={t`Address`}>
        <Fact label={t`Mailbox`}>
          {channel.addresses.length ? (
            <Addresses list={channel.addresses} />
          ) : (
            t`The mailbox of whoever starts it`
          )}
        </Fact>
        <Fact label={t`When people reply`}>{t`It reads the reply and answers.`}</Fact>
      </Group>
      <Group title={t`How it writes`}>
        <Fact label={t`Style`}>
          <button type="button" className={linkClass} onClick={() => onSection('goal')}>
            <Trans>As its instructions say</Trans>
          </button>
        </Fact>
        <Rows rows={rows('messages', 'pages')} />
      </Group>
    </>
  );
}

type Template = Extract<JobPlanVersion['access'][number], { kind: 'whatsapp_template' }>;

export function TemplatePreview({ template }: { template: Template }) {
  return (
    <div className="w-fit max-w-full rounded-2xl rounded-bl-sm border border-black/10 bg-white text-black shadow-sm wrap-anywhere dark:border-white/10 dark:bg-[#242626] dark:text-[#fafafa]">
      <div className="space-y-1 whitespace-pre-wrap px-3 py-2">
        {template.header && (
          <p dir="auto" className="font-semibold">
            {template.header}
          </p>
        )}
        <p dir="auto">{template.body}</p>
        {template.footer && (
          <p dir="auto" className="text-xs opacity-75">
            {template.footer}
          </p>
        )}
      </div>
      {template.buttons.map((button, index) => (
        <div
          dir="auto"
          // biome-ignore lint/suspicious/noArrayIndexKey: static template slots can repeat labels.
          key={index}
          className="border-t border-current/10 px-3 py-2 text-center font-medium text-[#107b49] dark:text-[#19c665]"
        >
          {button.text}
        </div>
      ))}
    </div>
  );
}

function WhatsAppFacts({ channel, onSection, ...parts }: ChannelFacts) {
  const { t } = useLingui();
  const { definition, active } = parts;
  const templates = (active?.access ?? []).flatMap((item) =>
    item.kind === 'whatsapp_template' ? [item] : [],
  );
  const can = definition?.actions.filter((action) => actionInChannel(action, 'text')) ?? [];
  return (
    <>
      <Group title={t`Number`}>
        <Fact label={t`WhatsApp number`}>
          {channel.addresses.length ? <Addresses list={channel.addresses} /> : t`No number yet.`}
        </Fact>
        {channel.answers ? (
          <Fact label={t`When people write`}>{t`It answers, at any hour.`}</Fact>
        ) : null}
        {templates.length ? (
          <Fact label={t`When it writes first`}>
            <ul className="flex flex-col gap-3">
              {templates.map((template) => (
                <li key={template.templateId}>
                  {template.name ? (
                    <TemplatePreview template={template} />
                  ) : (
                    t`Unavailable WhatsApp template`
                  )}
                </li>
              ))}
            </ul>
          </Fact>
        ) : null}
      </Group>
      {definition && channel.answers ? (
        <Group title={t`In a chat`}>
          <Said label={t`Writing style`} text={definition.text.style} />
          <OnTheSpot sentences={actionSentences(can)} onSection={onSection} />
        </Group>
      ) : null}
    </>
  );
}

function OnTheSpot({
  sentences,
  onSection,
}: {
  sentences: string[];
  onSection: (section: SetupSection) => void;
}) {
  const { t } = useLingui();
  return (
    <Fact label={t`Can do on the spot`}>
      {sentences.length ? <Lines items={sentences} /> : <p>{t`Only talk`}</p>}
      <button type="button" className={linkClass} onClick={() => onSection('may')}>
        <Trans>What the agent can do</Trans>
      </button>
    </Fact>
  );
}

function PhoneFacts({ channel, onSection, ...parts }: ChannelFacts) {
  const { t, i18n } = useLingui();
  const { overview, agent, definition, plan, changes, editable, refresh } = parts;
  const { session } = useWorkspace();
  const objects = useNamedObjects(!!definition?.records.match.length);
  const rows = usePlanRows(parts);
  const admin = editable && canMutate(session, 'admin');
  const fields = objects.flatMap(({ one, fields }) => fields.map((field) => ({ ...field, one })));
  const match = (definition?.records.match ?? []).flatMap((id) => {
    const field = fields.find((entry) => entry.id === id);
    return field ? [`${field.one} · ${field.label}`] : [];
  });
  const id = overview.agentId;
  if (!id || !agent || !definition)
    return (
      <Group title={t`Number`}>
        <Fact label={t`Calls from`}>
          <Addresses list={channel.addresses} />
        </Fact>
        <Rows rows={rows('messages')} />
      </Group>
    );
  const { voice, actions } = definition;
  const handOver = actions.find(({ name }) => name === definition.handOver);
  const can = actions.filter((action) => actionInChannel(action, 'voice') && action !== handOver);
  return (
    <>
      <Group title={t`Number`}>
        <Fact label={t`Phone number`}>
          <VoiceNumbers
            id={id}
            numbers={agent.phoneNumbers}
            whatsapp={agent.whatsappNumbers}
            admin={admin}
            onChange={() => void refresh()}
          />
        </Fact>
        {channel.answers ? (
          <Fact label={t`When people call`}>{t`It answers, at any hour.`}</Fact>
        ) : null}
        {channel.starts ? (
          <Fact label={t`When it calls`}>
            {channel.addresses.length ? (
              <Trans>
                From <bdi dir="ltr">{channel.addresses.join(', ')}</bdi>
              </Trans>
            ) : (
              t`From its own number`
            )}
          </Fact>
        ) : null}
        <Fact label={t`Call from a web page`}>
          <WebLinks
            id={id}
            links={agent.webLinks}
            admin={admin}
            available={agent.webLinksAvailable}
            onChange={() => void refresh()}
          />
        </Fact>
      </Group>
      <Group title={t`How it sounds`}>
        <Said label={t`When people call`} text={`“${voice.greeting}”`} />
        <Said
          label={t`When it calls`}
          text={voice.outboundGreeting && `“${voice.outboundGreeting}”`}
        />
        <Said label={t`Voice`} text={voice.voice} />
        <Said label={t`Speaking style`} text={voice.style} />
      </Group>
      <Group title={t`During a call`}>
        <Fact label={t`Knows who’s calling`}>
          {match.length
            ? t`By the number they call from: ${match.join(', ')}`
            : definition.records.match.length
              ? t`By the number they call from`
              : t`No`}
        </Fact>
        <OnTheSpot sentences={actionSentences(can)} onSection={onSection} />
        <Said label={t`If it can’t help`} text={handOver && actionSentences([handOver])[0]} />
        <Fact label={t`After the call`}>
          {plan
            ? t`The call is saved. If it already follows the caller, it plans the next step from what was said.`
            : t`The call is saved with a summary.`}
        </Fact>
      </Group>
      <Group title={t`Call limits`}>
        <Fact label={t`Longest call`}>{callLengthText(voice.maxSeconds, i18n)}</Fact>
        <Fact label={t`Silence`}>{t`Hangs up after ${voice.silenceSeconds} seconds`}</Fact>
        <Fact label={t`Recording`}>{voice.record ? t`On, when the line allows it` : t`Off`}</Fact>
      </Group>
      <AfterCalls id={id} changes={changes} />
    </>
  );
}
