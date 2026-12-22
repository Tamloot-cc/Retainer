import { Plural, Trans, useLingui } from '@lingui/react/macro';
import type { CreatePageLinkInput, PageDetail, PageLink } from '@retainer/shared';
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useId, useState } from 'react';
import { api, hasScope, useWorkspace } from '../../api/client.js';
import { readWithStaleData } from '../../api/read-errors.js';
import { useUiFormat } from '../../locales/format.js';
import { actorLabel } from '../../provenance/index.js';
import {
  ActionGroup,
  Button,
  CopyButton,
  copyText,
  Dialog,
  Empty,
  ExternalLink,
  FormField,
  Input,
  Loading,
  Notice,
  Segmented,
} from '../../ui/index.js';
import { byCursor, QueryError, ReadMore } from '../state.js';
import {
  EMPTY_PERSONAL,
  InvalidJson,
  missingInput,
  type Personal,
  PersonalizeFields,
  personalization,
} from './personalize.js';
import { LinkStatusBadge, PageRecordLink, PagesFailure, pagesKey, VisibleData } from './shared.js';

export function usePageLinks(page: string) {
  const { session } = useWorkspace();
  return useInfiniteQuery({
    queryKey: [...pagesKey(session.workspace.id), 'links', page],
    queryFn: (context) =>
      readWithStaleData(context, () =>
        api.pageLinks(page, {
          cursor: context.pageParam,
          limit: 50,
          signal: context.signal,
        } as never),
      ),
    ...byCursor,
  });
}

export function LinksTab({
  page,
  onCreate,
}: {
  page: PageDetail;
  onCreate?: (() => void) | undefined;
}) {
  const { t } = useLingui();
  const links = usePageLinks(page.id);
  const items = links.data?.pages.flatMap((part) => part.items) ?? [];
  return (
    <div className="grid gap-4">
      {links.error && !links.isFetchNextPageError ? (
        <QueryError
          error={links.error}
          title={links.data ? t`Couldn’t refresh the links` : t`Couldn’t load the links`}
          stale={links.data ? t`Showing the last loaded links.` : undefined}
          retry={() => void links.refetch()}
          retrying={links.isFetching}
        />
      ) : null}
      {links.isPending ? (
        <Loading>
          <Trans>Loading links…</Trans>
        </Loading>
      ) : items.length ? (
        <ul className="divide-y divide-border rounded-lg border border-border">
          {items.map((link) => (
            <LinkRow key={link.id} link={link} />
          ))}
        </ul>
      ) : links.isSuccess ? (
        <Empty
          title={t`No links yet`}
          description={
            page.state === 'published'
              ? t`Create a public link to share with anyone, or a personalized link for one person.`
              : t`Publish the page, then create a link to it.`
          }
          action={
            onCreate ? (
              <Button touch onClick={onCreate}>
                <Trans>Create link</Trans>
              </Button>
            ) : undefined
          }
        />
      ) : null}
      <ReadMore query={links} label={t`Show more links`} failure={t`Couldn’t load more links`} />
    </div>
  );
}

function LinkRow({ link }: { link: PageLink }) {
  const { t } = useLingui();
  const format = useUiFormat();
  const { session } = useWorkspace();
  const client = useQueryClient();
  const [confirming, setConfirming] = useState(false);
  const [copied, setCopied] = useState(false);
  const editable = hasScope(session, 'write');
  const opens = link.status === 'active' || link.status === 'paused';
  // The list never holds addresses, so copying asks for this one.
  const copy = useMutation({
    mutationFn: async () => {
      setCopied(false);
      const { url } = await api.pageLink(link.id, { url: true });
      if (!url) return null;
      if (!(await copyText(url))) return url;
      setCopied(true);
      return null;
    },
  });
  const revoke = useMutation({
    mutationFn: () => api.revokePageLink(link.id),
    onSuccess: () => {
      setConfirming(false);
      void client.invalidateQueries({ queryKey: pagesKey(session.workspace.id) });
    },
  });
  const created = format.date(new Date(link.createdAt), { dateStyle: 'medium' });
  const expires =
    link.expiresAt &&
    format.timestamp(new Date(link.expiresAt), { dateStyle: 'medium' }, { timeStyle: 'short' });
  const version = link.version;
  const author = actorLabel(link.createdBy);
  const name =
    link.label ??
    link.recipient?.record?.label ??
    (link.mode === 'public' ? t`Public link` : t`Personalized link`);
  return (
    <li className="grid gap-2 px-4 py-3 text-sm">
      <div className="flex flex-wrap items-center gap-2">
        <span className="min-w-0 flex-1 font-medium wrap-anywhere" dir="auto">
          {name}
        </span>
        <LinkStatusBadge status={link.status} />
      </div>
      <div className="flex flex-wrap gap-x-3 gap-y-1 text-xs text-muted-foreground">
        <span>{link.mode === 'public' ? t`Public` : t`Personalized`}</span>
        <span>{t`Version ${version}`}</span>
        <span>{expires ? t`Expires ${expires}` : t`No expiry`}</span>
        <span>{t`Created ${created} by ${author}`}</span>
      </div>
      {link.recipient || link.context.length ? (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
          {link.recipient ? (
            <span className="flex min-w-0 items-center gap-1">
              <Trans>For</Trans> <PageRecordLink record={link.recipient} />
            </span>
          ) : null}
          {link.context.length ? (
            <span className="flex min-w-0 flex-wrap items-center gap-x-2">
              <Trans>About</Trans>
              {link.context.map((record) => (
                <PageRecordLink key={record.id} record={record} />
              ))}
            </span>
          ) : null}
        </div>
      ) : null}
      {editable && opens ? (
        <ActionGroup>
          <Button size="small" touch disabled={copy.isPending} onClick={() => copy.mutate()}>
            {copied ? <Trans>Copied</Trans> : <Trans>Copy link</Trans>}
          </Button>
          <Button size="small" variant="ghost" touch onClick={() => setConfirming(true)}>
            <Trans context="page link">Revoke</Trans>
          </Button>
        </ActionGroup>
      ) : null}
      <span className="sr-only" role="status">
        {copied ? t`Copied` : ''}
      </span>
      {copy.error ? <PagesFailure error={copy.error} /> : null}
      {copy.data ? (
        <Input readOnly dir="ltr" aria-label={t`Link address`} value={copy.data} />
      ) : null}
      <Dialog
        open={confirming}
        onOpenChange={(open) => {
          if (!revoke.isPending) setConfirming(open);
        }}
        closeDisabled={revoke.isPending}
        title={t`Revoke this link?`}
        description={t`It stops opening and taking answers, for good. Answers already sent stay.`}
      >
        {revoke.error ? <PagesFailure error={revoke.error} /> : null}
        <ActionGroup className="justify-end">
          <Button disabled={revoke.isPending} onClick={() => setConfirming(false)}>
            <Trans>Cancel</Trans>
          </Button>
          <Button variant="destructive" disabled={revoke.isPending} onClick={() => revoke.mutate()}>
            <Trans>Revoke link</Trans>
          </Button>
        </ActionGroup>
      </Dialog>
    </li>
  );
}

type Review = {
  input: CreatePageLinkInput;
  key: string;
  data: Record<string, unknown>;
  url: string;
};

/** Public or personalized, then exactly what the visitor will see, then the address. */
export function CreateLinkDialog({
  page,
  version,
  onClose,
}: {
  page: PageDetail;
  /** The version the person sees as current when they open this. */
  version: number;
  onClose: () => void;
}) {
  const { t } = useLingui();
  const id = useId();
  const { session } = useWorkspace();
  const client = useQueryClient();
  const source = useQuery({
    queryKey: [...pagesKey(session.workspace.id), 'version', page.id, version],
    queryFn: ({ signal }) => api.page(page.id, { source: true, version, signal }),
  });
  const parameters = source.data?.source?.parameters ?? [];
  // A page that must be filled in for each person has no public link.
  const personalOnly = parameters.some(
    (parameter) => parameter.required || (parameter.type === 'record' && parameter.recipient),
  );
  const [picked, setMode] = useState<'public' | 'personalized'>();
  const mode = personalOnly ? 'personalized' : (picked ?? 'public');
  const [personal, setPersonal] = useState<Personal>(EMPTY_PERSONAL);
  const [label, setLabel] = useState('');
  const [expiry, setExpiry] = useState('');
  const [reviewed, setReviewed] = useState<Review>();
  const review = useMutation({
    mutationFn: async (): Promise<Review> => {
      const filled = mode === 'personalized' ? personalization(parameters, personal) : {};
      const { data, url } = await api.previewPage(page.id, { version, ...filled });
      return {
        input: {
          version,
          ...filled,
          ...(label.trim() ? { label: label.trim() } : {}),
          ...(expiry ? { expiresAt: new Date(expiry).toISOString() } : {}),
        },
        // One key per review, so trying again after a lost reply can't issue a second link.
        key: crypto.randomUUID(),
        data,
        url,
      };
    },
    onSuccess: setReviewed,
  });
  const create = useMutation({
    mutationFn: ({ input, key }: Review) => api.createPageLink(page.id, input, key),
    onSuccess: () => client.invalidateQueries({ queryKey: pagesKey(session.workspace.id) }),
  });
  const url = create.data?.url;
  const past = !!expiry && new Date(expiry).getTime() <= Date.now();
  const step = create.data ? 'done' : reviewed ? 'review' : 'form';
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !create.isPending) onClose();
      }}
      closeDisabled={create.isPending}
      title={
        step === 'done' ? t`Link created` : step === 'review' ? t`Check the link` : t`Create link`
      }
      description={
        step === 'done'
          ? t`Nothing was sent. Copy the link and send it yourself.`
          : step === 'review'
            ? t`The link keeps these values, even if the records change later or are deleted. Revoke it to stop it.`
            : t`The link always opens version ${version}, even after you publish a newer one.`
      }
    >
      {source.error ? (
        <QueryError
          error={source.error}
          title={t`Couldn’t load this version`}
          retry={() => void source.refetch()}
          retrying={source.isFetching}
        />
      ) : source.isPending ? (
        <Loading>
          <Trans>Loading…</Trans>
        </Loading>
      ) : step === 'done' ? (
        <div className="grid gap-4">
          {url ? (
            <div className="flex items-center gap-2">
              <Input
                touch
                readOnly
                dir="ltr"
                aria-label={t`Link address`}
                value={url}
                onFocus={(event) => event.target.select()}
              />
              <CopyButton value={url} label={t`Copy link`} />
            </div>
          ) : null}
          <ActionGroup className="justify-end">
            <Button variant="primary" onClick={onClose}>
              <Trans>Done</Trans>
            </Button>
          </ActionGroup>
        </div>
      ) : reviewed ? (
        <div className="grid gap-4">
          <h3 className="text-sm font-semibold">
            <Trans>The visitor can see</Trans>
          </h3>
          <VisibleData data={reviewed.data} />
          <div className="text-sm">
            <ExternalLink href={reviewed.url}>
              <Trans>Open a preview</Trans>
            </ExternalLink>
          </div>
          {create.error ? <PagesFailure error={create.error} /> : null}
          <ActionGroup className="justify-end">
            <Button
              disabled={create.isPending}
              onClick={() => {
                create.reset();
                setReviewed(undefined);
              }}
            >
              <Trans>Back</Trans>
            </Button>
            <Button
              variant="primary"
              disabled={create.isPending}
              onClick={() => create.mutate(reviewed)}
            >
              <Trans>Create link</Trans>
            </Button>
          </ActionGroup>
        </div>
      ) : (
        <form
          className="grid gap-4"
          onSubmit={(event) => {
            event.preventDefault();
            review.mutate();
          }}
        >
          {personalOnly ? null : (
            <Segmented
              className="w-fit"
              label={t`Who is it for?`}
              value={mode}
              options={[
                { value: 'public', label: t`Public` },
                { value: 'personalized', label: t`Personalized` },
              ]}
              onChange={setMode}
            />
          )}
          <p className="text-sm text-muted-foreground">
            {mode === 'public'
              ? t`Everyone who opens it sees the same page. Use one link for many people.`
              : t`Made for one person. Create a new link for each. Anyone who has the link can open it and answer.`}
          </p>
          {mode === 'personalized' ? (
            <PersonalizeFields parameters={parameters} value={personal} onChange={setPersonal} />
          ) : null}
          <FormField label={t`Your note`} hint={t`Optional. Visitors never see it.`}>
            <Input
              touch
              aria-label={t`Your note`}
              dir="auto"
              maxLength={200}
              value={label}
              onChange={(event) => setLabel(event.target.value)}
            />
          </FormField>
          <FormField
            label={t`Stops working on`}
            hint={t`Optional, in your time zone`}
            {...(past ? { error: t`Choose a time in the future.`, errorId: `${id}-past` } : {})}
          >
            <Input
              touch
              type="datetime-local"
              aria-label={t`Stops working on`}
              aria-invalid={past || undefined}
              aria-describedby={past ? `${id}-past` : undefined}
              value={expiry}
              onChange={(event) => setExpiry(event.target.value)}
            />
          </FormField>
          {review.error instanceof InvalidJson ? (
            <Notice error>
              <Trans>Write the personalization as one JSON object.</Trans>
            </Notice>
          ) : review.error ? (
            <PagesFailure error={review.error} />
          ) : null}
          <ActionGroup className="justify-end">
            <Button onClick={onClose}>
              <Trans>Cancel</Trans>
            </Button>
            <Button
              type="submit"
              variant="primary"
              disabled={
                review.isPending ||
                past ||
                (mode === 'personalized' && missingInput(parameters, personal))
              }
            >
              <Trans>Check link</Trans>
            </Button>
          </ActionGroup>
        </form>
      )}
    </Dialog>
  );
}

/** Links a publish reopens, on the versions they were made from. */
export function ResumedLinks({ links }: { links: { version: number; links: number }[] }) {
  if (!links.length) return null;
  return (
    <ul className="list-disc ps-5 text-sm">
      {links.map(({ version, links: count }) => (
        <li key={version}>
          <Plural
            value={count}
            one={`# link opens again on version ${version}`}
            other={`# links open again on version ${version}`}
          />
        </li>
      ))}
    </ul>
  );
}
