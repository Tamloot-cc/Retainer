import { Trans, useLingui } from '@lingui/react/macro';
import type { PageAnswer, PageDetail, PageParameter, PagePreview } from '@retainer/shared';
import { useMutation } from '@tanstack/react-query';
import { useEffect, useId, useRef, useState } from 'react';
import { api } from '../../api/client.js';
import { useUiFormat } from '../../locales/format.js';
import { Button, ExternalLink, FormField, Input, Notice, Segmented } from '../../ui/index.js';
import {
  EMPTY_PERSONAL,
  InvalidJson,
  jsonObject,
  type Personal,
  PersonalizeFields,
  personalization,
} from './personalize.js';
import { PagesFailure, VisibleData } from './shared.js';

type Attempt = { ok: boolean; answers?: PageAnswer[] | undefined };

/** What the preview says a form or script sent. The page is the author's, so nothing in it is trusted. */
function attemptIn(data: unknown): Attempt | undefined {
  if (!data || typeof data !== 'object') return undefined;
  const message = data as Record<string, unknown>;
  if (message.type !== 'retainer:page-preview' || typeof message.ok !== 'boolean') return undefined;
  const answers = Array.isArray(message.answers)
    ? message.answers.filter(
        (answer): answer is PageAnswer =>
          !!answer &&
          typeof answer === 'object' &&
          typeof answer.name === 'string' &&
          typeof answer.value === 'string',
      )
    : undefined;
  return { ok: message.ok, answers };
}

export function Answers({ answers }: { answers: readonly PageAnswer[] }) {
  if (!answers.length)
    return (
      <p className="text-sm text-muted-foreground">
        <Trans>The form was sent empty.</Trans>
      </p>
    );
  return (
    <dl className="divide-y divide-border rounded-lg border border-border text-sm">
      {answers.map((answer, index) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: names repeat, and the order is the answer's own.
        <div key={index} className="grid gap-1 px-3 py-2 sm:grid-cols-[minmax(6rem,12rem)_1fr]">
          <dt className="text-muted-foreground wrap-anywhere">
            <bdi>{answer.name}</bdi>
          </dt>
          <dd className="min-w-0 whitespace-pre-wrap wrap-anywhere" dir="auto">
            {answer.value}
          </dd>
        </div>
      ))}
    </dl>
  );
}

/** The page on its own address, labelled from outside its document. Key it by the preview's URL. */
export function PreviewFrame({ preview }: { preview: PagePreview }) {
  const { t } = useLingui();
  const format = useUiFormat();
  const frame = useRef<HTMLIFrameElement>(null);
  const [attempt, setAttempt] = useState<Attempt>();
  useEffect(() => {
    const listen = (event: MessageEvent) => {
      if (!frame.current || event.source !== frame.current.contentWindow) return;
      const next = attemptIn(event.data);
      if (next) setAttempt(next);
    };
    window.addEventListener('message', listen);
    return () => window.removeEventListener('message', listen);
  }, []);
  const expires = format.time(new Date(preview.expiresAt), { timeStyle: 'short' });
  return (
    <section aria-label={t`Preview`} className="grid gap-3">
      <div className="flex flex-wrap items-center justify-between gap-2 text-sm">
        <span className="font-medium">
          <Trans>Preview. Its form saves nothing.</Trans>
        </span>
        <span className="flex flex-wrap items-center gap-3 text-muted-foreground">
          <span>{t`Works until ${expires}`}</span>
          <ExternalLink href={preview.url}>
            <Trans>Open full size</Trans>
          </ExternalLink>
        </span>
      </div>
      {preview.warnings.length ? (
        <Notice warning>
          <Trans>Some of this page won’t work for visitors:</Trans>
          <ul className="mt-1 list-disc ps-4" dir="ltr" lang="en">
            {preview.warnings.map((warning) => (
              <li key={warning}>{warning}</li>
            ))}
          </ul>
        </Notice>
      ) : null}
      <iframe
        ref={frame}
        src={preview.url}
        title={t`Page preview`}
        referrerPolicy="no-referrer"
        className="h-[70dvh] min-h-80 w-full rounded-lg border border-border bg-white"
      />
      {attempt ? (
        <div role="status" className="grid gap-2">
          <p className="text-sm font-medium">
            {attempt.ok
              ? t`The form works. A visitor would have sent:`
              : t`The form was sent, but its answers would be refused. Check the page for the reason.`}
          </p>
          {attempt.ok && attempt.answers ? <Answers answers={attempt.answers} /> : null}
        </div>
      ) : null}
    </section>
  );
}

/** Previews the saved draft with sample text, or with real inputs and records. */
export function PreviewTab({
  page,
  parameters,
  unsaved,
}: {
  page: PageDetail;
  parameters: readonly PageParameter[];
  unsaved: boolean;
}) {
  const { t } = useLingui();
  const id = useId();
  const [mode, setMode] = useState<'sample' | 'records'>('sample');
  const [sample, setSample] = useState<Record<string, string>>({});
  const [personal, setPersonal] = useState<Personal>(EMPTY_PERSONAL);
  const names = parameters.flatMap((parameter) =>
    parameter.type === 'record' ? Object.keys(parameter.fields ?? {}) : [parameter.key],
  );
  const show = useMutation({
    mutationFn: async () => {
      if (mode === 'records')
        return api.previewPage(page.id, {
          revision: page.revision,
          ...personalization(parameters, personal),
        });
      const data = parameters.length
        ? Object.fromEntries(
            Object.entries(sample).filter(([name, value]) => value && names.includes(name)),
          )
        : (jsonObject(personal.json) ?? {});
      return api.previewPage(page.id, { revision: page.revision, data });
    },
  });
  return (
    <div className="grid gap-5">
      {unsaved ? (
        <Notice warning announce={false}>
          <Trans>This shows the last saved draft. Save your changes to preview them.</Trans>
        </Notice>
      ) : null}
      <form
        className="grid max-w-2xl gap-4"
        onSubmit={(event) => {
          event.preventDefault();
          show.mutate();
        }}
      >
        <Segmented
          className="w-fit"
          label={t`Preview with`}
          value={mode}
          options={[
            { value: 'sample', label: t`Sample text` },
            { value: 'records', label: t`Real records` },
          ]}
          onChange={setMode}
        />
        {mode === 'records' || !parameters.length ? (
          <PersonalizeFields parameters={parameters} value={personal} onChange={setPersonal} />
        ) : (
          names.map((name) => (
            <FormField key={name} label={name} hint={t`Optional`}>
              <Input
                touch
                id={`${id}-${name}`}
                aria-label={name}
                dir="auto"
                value={sample[name] ?? ''}
                onChange={(event) => setSample({ ...sample, [name]: event.target.value })}
              />
            </FormField>
          ))
        )}
        <div>
          <Button type="submit" variant="primary" touch disabled={show.isPending}>
            {show.isPending ? <Trans>Opening preview…</Trans> : <Trans>Show preview</Trans>}
          </Button>
        </div>
      </form>
      {show.error instanceof InvalidJson ? (
        <Notice error>
          <Trans>Write the personalization as one JSON object.</Trans>
        </Notice>
      ) : show.error ? (
        <PagesFailure error={show.error} />
      ) : null}
      {show.data ? (
        <>
          <div className="grid gap-2">
            <h2 className="text-sm font-semibold">
              <Trans>What the visitor’s page receives</Trans>
            </h2>
            <VisibleData data={show.data.data} />
          </div>
          <PreviewFrame key={show.data.url} preview={show.data} />
        </>
      ) : null}
    </div>
  );
}
