import { Trans, useLingui } from '@lingui/react/macro';
import {
  EXAMPLE_PAGE_HTML,
  EXAMPLE_PAGE_PARAMETERS,
  PAGE_LIMITS,
  type PageDetail,
  type PageSource,
} from '@retainer/shared';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
import { type ReactNode, useId, useRef, useState } from 'react';
import { api, hasScope, useWorkspace } from '../../api/client.js';
import { ActionGroup, Button, Disclosure, Input, Label, Notice, Page } from '../../ui/index.js';
import { useDraft } from '../draft.js';
import { objectByName } from '../state.js';
import { ParameterEditor, type ParameterRow, parametersOf, rowsOf } from './parameters.js';
import { PagesFailure, PagesNotConfigured, pagesKey } from './shared.js';

export type PageDraft = { title: string; html: string; rows: ParameterRow[]; revision: number };

const contentOf = ({ title, html, rows }: PageDraft) =>
  JSON.stringify([title.trim(), html, parametersOf(rows)]);

/** Compares the HTML itself: it can be half a megabyte, and this runs on every render. */
const sameContent = (a: PageDraft, b: PageDraft) =>
  a.title.trim() === b.title.trim() &&
  a.html === b.html &&
  JSON.stringify(parametersOf(a.rows)) === JSON.stringify(parametersOf(b.rows));

/** A page's unsaved edits, which last across its tabs until they are saved or dropped. */
export function usePageDraft(id: string, source: PageSource | undefined) {
  const { draft, write, clear } = useDraft<PageDraft>('page', id);
  const saved = source && {
    title: source.title,
    html: source.html,
    rows: rowsOf(source.parameters),
    revision: source.revision,
  };
  const value = draft?.value ?? saved;
  return {
    value,
    write,
    /** Drops the edits as they were when this was read, never something typed since. */
    clear: () => draft && clear(draft.revision),
    unsaved: !!draft && !!saved && !sameContent(draft.value, saved),
    /** Someone saved a newer draft under these edits. */
    stale: !!draft && !!saved && draft.value.revision !== saved.revision,
  };
}

function SourceFields({
  value,
  disabled = false,
  onChange,
}: {
  value: PageDraft;
  /** Read only, though the file can still be downloaded. */
  disabled?: boolean;
  onChange: (value: PageDraft) => void;
}) {
  const { t } = useLingui();
  const id = useId();
  const file = useRef<HTMLInputElement>(null);
  const [refused, setRefused] = useState<'large' | 'unreadable'>();
  const limit = PAGE_LIMITS.htmlBytes / 1024;
  const size = value.html && Math.ceil(new Blob([value.html]).size / 1024);
  function download() {
    const url = URL.createObjectURL(new Blob([value.html], { type: 'text/html' }));
    const link = document.createElement('a');
    link.href = url;
    link.download = `${value.title.trim() || 'page'}.html`;
    link.click();
    // The browser reads the file after this handler returns.
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
  }
  async function load(chosen: File | undefined) {
    setRefused(undefined);
    if (!chosen) return;
    if (chosen.size > PAGE_LIMITS.htmlBytes) return setRefused('large');
    try {
      const html = new TextDecoder('utf-8', { fatal: true }).decode(await chosen.arrayBuffer());
      onChange({ ...value, html, title: value.title || chosen.name.replace(/\.html?$/i, '') });
    } catch {
      setRefused('unreadable');
    }
  }
  return (
    <>
      <Label htmlFor={`${id}-title`}>
        <Trans>Title</Trans>
        <Input
          touch
          id={`${id}-title`}
          dir="auto"
          required
          maxLength={200}
          disabled={disabled}
          value={value.title}
          onChange={(event) => onChange({ ...value, title: event.target.value })}
        />
      </Label>
      <div className="grid gap-1.5">
        <span className="text-sm font-medium">
          <Trans>HTML file</Trans>
        </span>
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-sm text-muted-foreground">
            <bdi>{size ? t`${size} KB` : t`No file chosen`}</bdi>
          </span>
          <input
            ref={file}
            type="file"
            accept=".html,.htm,text/html"
            aria-label={t`HTML file`}
            hidden
            onChange={(event) => {
              void load(event.target.files?.[0]);
              // The same file can be chosen again after an edit outside.
              event.target.value = '';
            }}
          />
          <Button size="small" touch disabled={disabled} onClick={() => file.current?.click()}>
            {size ? <Trans>Replace file</Trans> : <Trans>Choose an HTML file</Trans>}
          </Button>
          {size ? (
            <Button size="small" variant="ghost" touch onClick={download}>
              <Trans>Download</Trans>
            </Button>
          ) : null}
        </div>
        <p className="text-xs text-muted-foreground">
          <Trans>
            One complete page with its styles, scripts and images inside it. Your agent can write
            and change it for you.
          </Trans>
        </p>
        {refused ? (
          <Notice error>
            {refused === 'large'
              ? t`This file is larger than ${limit} KB.`
              : t`This file isn’t UTF-8 text, so it can’t be used.`}
          </Notice>
        ) : null}
      </div>
      <Disclosure summary={t`Personalize each link`}>
        <div className="grid gap-3 px-3 pb-3">
          <p className="text-sm text-muted-foreground">
            <Trans>
              These inputs are filled in for each link. The page reads them from{' '}
              <code dir="ltr">window.retainer.data</code>, and its visitor can see all of them.
            </Trans>
          </p>
          <fieldset disabled={disabled} className="m-0 min-w-0 border-0 p-0">
            <ParameterEditor rows={value.rows} onChange={(rows) => onChange({ ...value, rows })} />
          </fieldset>
        </div>
      </Disclosure>
    </>
  );
}

export function NewPagePage() {
  const { t } = useLingui();
  const { session, schema } = useWorkspace();
  const navigate = useNavigate();
  const client = useQueryClient();
  const { draft, write, clear } = useDraft<PageDraft>('page', 'new');
  const value = draft?.value ?? { title: '', html: '', rows: [], revision: 0 };
  // One key per attempt at the same content, so a retry after a lost reply can't make two pages.
  const attempt = useRef({ content: '', key: '' });
  const create = useMutation({
    mutationFn: () => {
      const content = contentOf(value);
      if (attempt.current.content !== content)
        attempt.current = { content, key: crypto.randomUUID() };
      const parameters = parametersOf(value.rows);
      return api.createPage(
        {
          title: value.title.trim(),
          html: value.html,
          ...(parameters.length ? { parameters } : {}),
        },
        attempt.current.key,
      );
    },
    onSuccess: async (page) => {
      if (draft) clear(draft.revision);
      void client.invalidateQueries({ queryKey: pagesKey(session.workspace.id) });
      await navigate({ to: '/pages/$id', params: { id: page.id }, search: { tab: 'preview' } });
    },
  });
  const example = () => {
    // The example greets a person, so it needs an object that holds people.
    const contact = schema.workspaceBindings?.current?.contact.object.name;
    const people = contact ? objectByName(schema, contact) : undefined;
    write({
      title: t`Appointment intake`,
      html: EXAMPLE_PAGE_HTML,
      rows: rowsOf(
        EXAMPLE_PAGE_PARAMETERS.map((parameter) =>
          parameter.type === 'record' && people?.fields.some(({ name }) => name === 'name')
            ? { ...parameter, object: people.nameSingular }
            : parameter.type === 'record'
              ? { key: 'name', label: t`Name`, type: 'text', required: true }
              : parameter,
        ),
      ),
      revision: 0,
    });
  };
  if (!hasScope(session, 'write'))
    return (
      <Page title={t`New page`} eyebrow={t`Pages`} eyebrowLink={{ to: '/pages' }}>
        <Notice>
          <Trans>You can read pages here, but not create them.</Trans>
        </Notice>
      </Page>
    );
  return (
    <Page title={t`New page`} eyebrow={t`Pages`} eyebrowLink={{ to: '/pages' }}>
      <form
        className="flex flex-col gap-4"
        onSubmit={(event) => {
          event.preventDefault();
          create.mutate();
        }}
      >
        {session.pagesAvailable ? null : <PagesNotConfigured />}
        {value.html ? null : (
          <div>
            <Button touch onClick={example}>
              <Trans>Start from an example</Trans>
            </Button>
          </div>
        )}
        <SourceFields value={value} onChange={write} />
        {create.error ? <PagesFailure error={create.error} /> : null}
        <ActionGroup>
          <Button
            type="submit"
            variant="primary"
            disabled={create.isPending || !value.title.trim() || !value.html.trim()}
          >
            <Trans>Save draft</Trans>
          </Button>
        </ActionGroup>
      </form>
    </Page>
  );
}

/** Edits the draft. Links keep the version they were made from until someone publishes. */
export function ContentTab({
  page,
  draft,
  onSaved,
}: {
  page: PageDetail;
  draft: ReturnType<typeof usePageDraft>;
  onSaved: (warnings: string[]) => void;
}) {
  const { session } = useWorkspace();
  const client = useQueryClient();
  const { value, stale, unsaved } = draft;
  const save = useMutation({
    mutationFn: (edited: PageDraft) =>
      api.updatePage(page.id, {
        revision: edited.revision,
        title: edited.title.trim(),
        html: edited.html,
        parameters: parametersOf(edited.rows),
      }),
    onSuccess: async (saved) => {
      await client.invalidateQueries({ queryKey: pagesKey(session.workspace.id) });
      draft.clear();
      onSaved(saved.warnings);
    },
  });
  if (!value) return null;
  const editable = hasScope(session, 'write');
  let notice: ReactNode = null;
  if (stale)
    notice = (
      <Notice warning>
        <Trans>Someone saved a newer draft while you were editing.</Trans>{' '}
        <Button
          size="small"
          touch
          onClick={() => {
            save.reset();
            draft.clear();
          }}
        >
          <Trans>Discard my edits and load it</Trans>
        </Button>
      </Notice>
    );
  else if (save.error) notice = <PagesFailure error={save.error} />;
  return (
    <form
      className="flex flex-col gap-4"
      onSubmit={(event) => {
        event.preventDefault();
        save.mutate(value);
      }}
    >
      <SourceFields value={value} disabled={!editable || save.isPending} onChange={draft.write} />
      {notice}
      {editable ? (
        <ActionGroup>
          <Button
            type="submit"
            variant="primary"
            disabled={
              !unsaved || stale || save.isPending || !value.title.trim() || !value.html.trim()
            }
          >
            <Trans>Save draft</Trans>
          </Button>
          {unsaved && !stale ? (
            <Button variant="ghost" disabled={save.isPending} onClick={draft.clear}>
              <Trans>Discard changes</Trans>
            </Button>
          ) : null}
        </ActionGroup>
      ) : null}
    </form>
  );
}
