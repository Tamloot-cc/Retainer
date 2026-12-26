import type { I18n } from '@lingui/core';
import { t as translate } from '@lingui/core/macro';
import { Trans, useLingui } from '@lingui/react/macro';
import type { ObjectView } from '@retainer/shared';
import { ArrowUpRight, Focus, X } from 'lucide-react';
import { type Ref, useId } from 'react';
import {
  Button,
  Code,
  type DiagramEdge,
  type DiagramEnd,
  Muted,
  TextButton,
} from '../../ui/index.js';
import { ApiLabel } from '../view.js';
import { type DiagramSelection, diagramEdgeSelection } from './diagram-model.js';
import { FieldDetails } from './field-sheet.js';
import { ABOUT_ROW, ANY_RECORD_NODE } from './schema-model.js';

function endpointLabel(end: DiagramEnd, objects: Map<string, ObjectView>, i18n: I18n) {
  if (end.node === ANY_RECORD_NODE) return translate(i18n)`Any record`;
  const object = objects.get(end.node);
  const row =
    end.row === ABOUT_ROW
      ? translate(i18n)`About`
      : object?.fields.find((f) => f.name === end.row)?.label;
  const name = object?.labelPlural ?? end.node;
  return row ? `${name} · ${row}` : name;
}

export function DiagramInspector({
  selection,
  objects,
  related,
  activeEdges,
  focused,
  headingRef,
  onFocusRelated,
  onInspect,
  onInspectEdge,
  onOpen,
  onClose,
}: {
  selection: DiagramSelection;
  objects: Map<string, ObjectView>;
  related: DiagramEdge[];
  activeEdges: ReadonlySet<string>;
  focused: boolean;
  headingRef: Ref<HTMLHeadingElement>;
  onFocusRelated: () => void;
  onInspect: (node: string, row?: string) => void;
  onInspectEdge: (edge: string) => void;
  onOpen: (node: string, row?: string) => void;
  onClose: () => void;
}) {
  const { t, i18n } = useLingui();
  const headingId = useId();
  const object = objects.get(selection.node);
  const field = object?.fields.find((f) => f.name === selection.row);
  const about = selection.row === ABOUT_ROW && object?.class === 'event';
  const title = about ? t`About` : (field?.label ?? object?.labelPlural ?? t`Any record`);
  const connections = selection.row ? related.filter((edge) => activeEdges.has(edge.id)) : related;

  return (
    <aside className="diagram-inspector" aria-labelledby={headingId}>
      <header className="flex items-center justify-between gap-2 border-b border-border px-3 py-2">
        <div className="min-w-0">
          {selection.row && object ? (
            <TextButton
              className="wrap-anywhere text-xs"
              onClick={() => onInspect(object.nameSingular)}
            >
              {object.labelPlural}
            </TextButton>
          ) : (
            <p className="text-xs text-muted-foreground">
              {object?.class === 'event' ? t`Event type` : object ? t`Object` : t`Built-in link`}
            </p>
          )}
          <h2
            id={headingId}
            ref={headingRef}
            tabIndex={-1}
            className="w-fit rounded-sm wrap-anywhere text-base font-semibold focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
          >
            {title}
          </h2>
        </div>
        <Button
          variant="ghost"
          size="icon"
          className="shrink-0 pointer-coarse:size-11"
          aria-label={t`Close inspector`}
          onClick={onClose}
        >
          <X size={16} aria-hidden />
        </Button>
      </header>
      <div
        key={JSON.stringify([selection.node, selection.row, selection.edge])}
        className="diagram-inspector-content flex flex-col gap-4 p-3"
      >
        <div className="flex flex-wrap gap-1.5">
          <Button
            size="small"
            className="pointer-coarse:min-h-11 aria-pressed:border-accent aria-pressed:bg-accent/10 aria-pressed:text-accent"
            aria-pressed={focused}
            onClick={onFocusRelated}
          >
            <Focus size={14} aria-hidden />
            <Trans>Focus on related objects</Trans>
          </Button>
          {object ? (
            <Button
              size="small"
              className="pointer-coarse:min-h-11"
              onClick={() => onOpen(object.nameSingular, field?.name)}
            >
              <ArrowUpRight size={14} aria-hidden />
              <Trans>Open in Objects</Trans>
            </Button>
          ) : null}
        </div>

        {about ? (
          <Muted>
            <Trans>An event can be about any number of records.</Trans>
          </Muted>
        ) : null}
        {!object ? (
          <Muted>
            <Trans>Events can be about any kind of record in this workspace.</Trans>
          </Muted>
        ) : null}
        {connections.length ? (
          <section className="space-y-2">
            <h3 className="text-sm font-semibold">
              <Trans>Relationships</Trans>
            </h3>
            <ul className="grid gap-2">
              {connections.map((edge) => {
                const end = diagramEdgeSelection(edge);
                const neighbor = edge.from.node === selection.node ? edge.to : edge.from;
                return (
                  <li key={edge.id} className="rounded-md border border-border bg-card p-2 text-xs">
                    <p className="wrap-anywhere font-medium text-foreground">
                      {endpointLabel(edge.from, objects, i18n)} <span aria-hidden>→</span>{' '}
                      {endpointLabel(edge.to, objects, i18n)}
                    </p>
                    <p className="mt-1 text-muted-foreground">{edge.description}</p>
                    <div className="mt-1 flex flex-wrap gap-1">
                      {!selection.row ? (
                        <Button
                          size="small"
                          variant="ghost"
                          className="pointer-coarse:min-h-11"
                          onClick={() => onInspectEdge(edge.id)}
                        >
                          <Trans>Inspect </Trans>
                          {end.row === ABOUT_ROW
                            ? t`About`
                            : (objects.get(end.node)?.fields.find((f) => f.name === end.row)
                                ?.label ?? t`field`)}
                        </Button>
                      ) : null}
                      {neighbor.node !== selection.node ? (
                        <Button
                          size="small"
                          variant="ghost"
                          className="pointer-coarse:min-h-11"
                          onClick={() => onInspect(neighbor.node)}
                        >
                          <Trans>Go to </Trans>
                          {objects.get(neighbor.node)?.labelPlural ?? t`Any record`}
                        </Button>
                      ) : null}
                    </div>
                  </li>
                );
              })}
            </ul>
          </section>
        ) : !selection.row ? (
          <Muted>
            <Trans>No relationships shown</Trans>
          </Muted>
        ) : null}

        {object && field ? (
          <FieldDetails object={object} field={field} onNavigate={onInspect} />
        ) : null}
        {object && !selection.row && object.fields.length ? (
          <details className="rounded-md border border-border">
            <summary className="cursor-pointer px-2.5 py-2 text-sm font-semibold pointer-coarse:min-h-11">
              <Trans>Fields ({object.fields.length})</Trans>
            </summary>
            <ul className="grid gap-0.5 border-t border-border p-1">
              {object.fields.map((item) => (
                <li key={item.name}>
                  <Button
                    size="small"
                    variant="ghost"
                    className="h-auto min-h-8 w-full justify-start whitespace-normal text-start pointer-coarse:min-h-11"
                    onClick={() => onInspect(object.nameSingular, item.name)}
                  >
                    {item.label}
                  </Button>
                </li>
              ))}
            </ul>
          </details>
        ) : null}
        {object && !selection.row ? (
          <div className="space-y-1">
            <ApiLabel name={object.nameSingular} />
            {object.description ? <Muted>{object.description}</Muted> : null}
          </div>
        ) : null}
      </div>
    </aside>
  );
}
