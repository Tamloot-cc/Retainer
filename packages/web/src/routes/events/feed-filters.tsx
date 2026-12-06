import type { FieldView } from '@retainer/shared';
import { ChevronDown, Layers, Lightbulb, ListFilter, MessagesSquare, Shapes } from 'lucide-react';
import { useMemo, useState } from 'react';
import { useWorkspace } from '../../api/client.js';
import { FieldPicker } from '../../fields/common.js';
import {
  ApiName,
  Button,
  Form,
  FormField,
  Input,
  OptionList,
  PanelBody,
  PanelHeader,
  Popover,
} from '../../ui/index.js';
import { useApiName } from '../developer.js';
import { objectByName, sortObjects } from '../state.js';
import {
  type FeedFilters,
  MODE_LABEL,
  modeOption,
  scopeSelected,
  scopeText,
} from './activity-state.js';

type Step = 'channel' | 'date' | 'linked';
const STEPS: { value: Step; label: string }[] = [
  { value: 'channel', label: 'Source' },
  { value: 'date', label: 'Date added' },
  { value: 'linked', label: 'Linked record' },
];

/** Adds a filter: first what to filter by, then its value. */
export function FeedFilterMenu({
  filters,
  anyEntity,
  onChange,
}: {
  filters: FeedFilters;
  anyEntity: FieldView;
  onChange: (next: FeedFilters) => void;
}) {
  const apiName = useApiName();
  const [open, setOpen] = useState(false),
    [step, setStep] = useState<Step | null>(null),
    [channel, setChannel] = useState(''),
    [from, setFrom] = useState(''),
    [to, setTo] = useState('');
  const linkedField = useMemo<FieldView>(
    () => ({
      ...anyEntity,
      name: 'linked',
      label: 'Linked record',
      settings: { ...anyEntity.settings, relationCardinality: 'many_to_one' },
    }),
    [anyEntity],
  );
  function choose(next: Step) {
    setStep(next);
    setChannel(filters.channel ?? '');
    setFrom(filters.from ?? '');
    setTo(filters.to ?? '');
  }
  const close = () => {
    setOpen(false);
    setStep(null);
  };
  const header = (title: string) => (
    <PanelHeader
      title={title}
      back={{ label: 'Choose another filter', onClick: () => setStep(null) }}
    />
  );
  return (
    <Popover
      label="Filter activity"
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (!next) setStep(null);
      }}
      trigger={
        <Button
          variant="ghost"
          size="small"
          aria-label="Filter"
          className="shrink-0 pointer-coarse:min-h-11"
        >
          <ListFilter size={14} aria-hidden />
          {/* An icon alone on a phone, so the bar keeps to one line. */}
          <span className="max-sm:hidden">Filter</span>
        </Button>
      }
    >
      {step === 'channel' ? (
        <>
          {header('Source')}
          <PanelBody>
            <Form
              autoFocus
              onSubmit={() => {
                onChange({ ...filters, channel: channel.trim() || undefined });
                close();
              }}
            >
              <FormField label="Source is" apiName={apiName('channel')}>
                <Input
                  aria-label="Source"
                  placeholder="gmail, zoom, web…"
                  value={channel}
                  onChange={(e) => setChannel(e.target.value)}
                />
              </FormField>
              <Button type="submit" variant="primary">
                Apply filter
              </Button>
            </Form>
          </PanelBody>
        </>
      ) : step === 'date' ? (
        <>
          {header('Date added')}
          <PanelBody>
            <Form
              autoFocus
              onSubmit={() => {
                onChange({ ...filters, from: from || undefined, to: to || undefined });
                close();
              }}
            >
              <FormField label="From" apiName={apiName('occurredAt')}>
                <Input
                  aria-label="From"
                  type="date"
                  value={from}
                  onChange={(e) => setFrom(e.target.value)}
                />
              </FormField>
              <FormField label="To">
                <Input
                  aria-label="To"
                  type="date"
                  value={to}
                  onChange={(e) => setTo(e.target.value)}
                />
              </FormField>
              <Button type="submit" variant="primary" disabled={!from && !to}>
                Apply filter
              </Button>
            </Form>
          </PanelBody>
        </>
      ) : step === 'linked' ? (
        <>
          {header('Linked record')}
          <FieldPicker
            field={linkedField}
            value={filters.linked ?? null}
            onChange={(id) => {
              onChange({ ...filters, linked: typeof id === 'string' && id ? id : undefined });
              close();
            }}
          />
        </>
      ) : (
        <OptionList
          label="Filter by"
          searchable={false}
          options={STEPS}
          onPick={(s) => choose(s as Step)}
        />
      )}
    </Popover>
  );
}

/**
 * What kinds of activity the feed shows: everything, conversations and
 * notes, record changes, or chosen types under those two headings.
 */
export function FeedScopeMenu({
  filters,
  onPick,
}: {
  filters: FeedFilters;
  onPick: (value: string) => void;
}) {
  const { schema } = useWorkspace(),
    apiName = useApiName();
  const types = sortObjects(schema.objects);
  const option = (t: (typeof types)[number], group: string) => {
    const name = apiName(t.nameSingular);
    return {
      value: t.nameSingular,
      label: t.labelPlural,
      group,
      ...(name
        ? {
            content: (
              <>
                {t.labelPlural}
                <ApiName>{name}</ApiName>
              </>
            ),
            keywords: name,
          }
        : {}),
    };
  };
  const { events, records } = MODE_LABEL;
  const options = [
    { value: modeOption('all'), label: MODE_LABEL.all },
    { value: modeOption('facts'), label: MODE_LABEL.facts },
    { value: modeOption('events'), label: `All ${events.toLowerCase()}`, group: events },
    ...types.filter((t) => t.class === 'event').map((t) => option(t, events)),
    { value: modeOption('records'), label: `All ${records.toLowerCase()}`, group: records },
    ...types.filter((t) => t.class !== 'event').map((t) => option(t, records)),
  ];
  const Icon = filters.types.length
    ? Shapes
    : { all: Layers, events: MessagesSquare, records: Layers, facts: Lightbulb }[filters.mode];
  const text = scopeText(filters, (t) => objectByName(schema, t)?.labelPlural ?? t);
  return (
    <Popover
      label="Show"
      className="w-[min(92vw,20rem)]"
      trigger={
        <Button
          variant="ghost"
          size="small"
          aria-label={`Show: ${text}`}
          className="max-w-[60%] shrink-0 bg-muted pointer-coarse:min-h-11"
        >
          <Icon size={14} aria-hidden />
          <span className="truncate">{text}</span>
          <ChevronDown size={14} aria-hidden className="text-muted-foreground" />
        </Button>
      }
    >
      <OptionList
        label="Show"
        multiple
        searchable={types.length > 7}
        options={options}
        selected={scopeSelected(filters)}
        onPick={onPick}
      />
    </Popover>
  );
}
