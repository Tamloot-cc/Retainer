import { Trans, useLingui } from '@lingui/react/macro';
import type { PageDetail, SharedPage } from '@retainer/shared';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { api, hasScope, useWorkspace } from '../../api/client.js';
import { ActionGroup, Button, copyText, Dialog, Input } from '../../ui/index.js';
import { objectByName, useReport } from '../state.js';
import { RecordSelect } from './record-select.js';
import { liveObject, PagesFailure, pagesKey } from './shared.js';

/** Copies a page's one address, or its address for a record. The first share publishes the page. */
export function useSharePage() {
  const { session } = useWorkspace();
  const client = useQueryClient();
  const report = useReport();
  return useMutation({
    mutationFn: async ({
      page,
      ...input
    }: {
      page: string;
      record?: string | undefined;
      /** Copies an open link, and never makes one in place of a link stopped meanwhile. */
      existing?: boolean;
    }) => {
      const shared = await api.sharePage(page, input);
      return { shared, copied: await copyText(shared.url) };
    },
    onSuccess: ({ shared, copied }) => {
      void client.invalidateQueries({ queryKey: pagesKey(session.workspace.id) });
      report(<ShareReport shared={shared} copied={copied} />);
    },
    onError: (error) => {
      void client.invalidateQueries({ queryKey: pagesKey(session.workspace.id) });
      report(<PagesFailure error={error} />, { error: true });
    },
  });
}

function ShareReport({ shared, copied }: { shared: SharedPage; copied: boolean }) {
  const { t } = useLingui();
  const name = shared.record?.record?.label;
  return (
    <span className="grid gap-2">
      <span>
        {copied ? (
          name ? (
            <Trans>
              Link for <bdi>{name}</bdi> copied. Anyone with it can open the page.
            </Trans>
          ) : (
            <Trans>Link copied. Anyone with it can open the page.</Trans>
          )
        ) : (
          <Trans>Copy the link from here:</Trans>
        )}
      </span>
      {copied ? null : <Input readOnly dir="ltr" aria-label={t`Link address`} value={shared.url} />}
    </span>
  );
}

type Recipient = { id: string; label: string };

/** Shares the live page. One filled from a record first asks for whom, so no link is a guess. */
export function ShareButton({
  page,
  recipient,
}: {
  page: PageDetail;
  /** The record the person chose to look at. */
  recipient?: Recipient | undefined;
}) {
  const { session } = useWorkspace();
  const [asking, setAsking] = useState(false);
  const share = useSharePage();
  const object = liveObject(page);
  if (!hasScope(session, 'write') || page.state === 'unpublished') return null;
  return (
    <>
      <Button
        variant="primary"
        touch
        disabled={!session.pagesAvailable || share.isPending}
        onClick={() => (object === null ? share.mutate({ page: page.id }) : setAsking(true))}
      >
        <Trans>Share</Trans>
      </Button>
      {asking && object !== null ? (
        <ShareDialog
          page={page}
          object={object}
          recipient={recipient}
          onClose={() => setAsking(false)}
        />
      ) : null}
    </>
  );
}

function ShareDialog({
  page,
  object: name,
  recipient,
  onClose,
}: {
  page: PageDetail;
  object: string;
  recipient: Recipient | undefined;
  onClose: () => void;
}) {
  const { t } = useLingui();
  const { schema } = useWorkspace();
  const [record, setRecord] = useState(recipient?.id);
  const share = useSharePage();
  const { version } = page;
  const label = objectByName(schema, name)?.labelSingular ?? name;
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !share.isPending) onClose();
      }}
      closeDisabled={share.isPending}
      title={t`Who is it for?`}
      description={
        version === null
          ? t`Sharing publishes the page. Anyone with the link can open it.`
          : page.unpublishedChanges
            ? t`The link shows version ${version}. Your newer changes aren’t published yet.`
            : t`Anyone with the link can open it.`
      }
    >
      <RecordSelect
        label={label}
        object={name}
        value={record ?? null}
        valueLabel={recipient?.id === record ? recipient?.label : undefined}
        onChange={setRecord}
      />
      <ActionGroup className="justify-end">
        <Button touch disabled={share.isPending} onClick={onClose}>
          <Trans>Cancel</Trans>
        </Button>
        <Button
          variant="primary"
          touch
          disabled={!record || share.isPending}
          onClick={() => share.mutate({ page: page.id, record }, { onSuccess: onClose })}
        >
          <Trans>Copy link</Trans>
        </Button>
      </ActionGroup>
    </Dialog>
  );
}
