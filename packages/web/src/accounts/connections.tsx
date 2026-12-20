import { Trans, useLingui } from '@lingui/react/macro';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import { account as accountApi, type Connection } from '../api/account.js';
import { readWithStaleData } from '../api/read-errors.js';
import { useUiLanguage } from '../locales/context.js';
import { isolate, useUiFormat } from '../locales/format.js';
import { failedToLoad, LocalizedQueryError } from '../routes/state.js';
import { Button, Dialog, Empty, Muted, Notice, Table, Td, Tr } from '../ui/index.js';
import { commonMessages } from '../ui/messages.js';
import {
  type AccountFailure,
  AccountFailureDetails,
  accountFailureMessage,
  accountFailures,
} from './account-errors.js';
import { localizedAppScope, shortDate } from './format.js';

function ConnectionName({ connection: c }: { connection: Connection }) {
  const { preview } = useUiLanguage();
  if (preview && c.cliMachineName !== undefined) {
    return (
      <Trans>
        Retainer CLI on <bdi dir="auto">{c.cliMachineName}</bdi>
      </Trans>
    );
  }
  return c.workspace ? (
    <Trans>
      <bdi dir="auto">{c.app.name}</bdi> for{' '}
      <bdi dir={c.person.name ? 'auto' : 'ltr'}>{c.person.name || c.person.email}</bdi>
    </Trans>
  ) : preview ? (
    <bdi dir="auto">{c.app.name}</bdi>
  ) : (
    c.app.name
  );
}

function ConnectionScopes({ connection: c }: { connection: Connection }) {
  const { t, i18n } = useLingui();
  const { preview } = useUiLanguage();
  const scopes = [
    ...c.scopes.map((scope) =>
      scope === 'recorder'
        ? c.recorderSchedule
          ? t`Read your schedule and access your recordings`
          : t`Manage your recordings`
        : localizedAppScope(i18n, scope),
    ),
    c.recorderLinkedIn && t`Sync LinkedIn messages with matching contacts`,
  ].filter((scope): scope is string => typeof scope === 'string');
  return preview ? new Intl.ListFormat(i18n.locale).format(scopes) : scopes.join('; ');
}

/**
 * Apps people connected through sign-in, such as "Claude for Dana" (accounts
 * spec 5.1): in a workspace's Settings for its admins, and in Your account
 * for the person who connected them. Disconnecting ends the app's access at
 * its next request.
 */
export function ConnectedApps({
  workspaceId,
  showWorkspace = false,
  onConnectionsLoaded,
}: {
  /** One workspace's apps; without it, the signed-in person's own everywhere. */
  workspaceId?: string;
  showWorkspace?: boolean;
  onConnectionsLoaded?: (connections: Connection[]) => void;
}) {
  const { t, i18n } = useLingui();
  const { preview } = useUiLanguage();
  const format = useUiFormat();
  const client = useQueryClient();
  const opener = useRef<HTMLButtonElement>(null);
  const region = useRef<HTMLDivElement>(null);
  const key = ['account', 'connections', workspaceId ?? 'mine'];
  const list = useQuery({
    queryKey: key,
    queryFn: async (context) => {
      const read = async () =>
        workspaceId
          ? (await accountApi.workspaceConnections(workspaceId)).connections
          : (await accountApi.connections()).connections;
      return preview ? readWithStaleData(context, read) : read();
    },
  });
  useEffect(() => {
    if (list.isSuccess) onConnectionsLoaded?.(list.data);
  }, [list.isSuccess, list.data, onConnectionsLoaded]);
  const [ending, setEnding] = useState<Connection | null>(null),
    [error, setError] = useState<AccountFailure | null>(null);
  const disconnect = useMutation({
    mutationFn: (id: string) => accountApi.disconnect(id),
    onSuccess: () => client.invalidateQueries({ queryKey: ['account', 'connections'] }),
    onError: (e) => setError({ error: e, message: accountFailures.disconnect }),
    onSettled: () => setEnding(null),
  });
  const blocked = disconnect.isPending || (preview && (error !== null || list.isError));
  if (!list.data)
    return failedToLoad(list) ? (
      <LocalizedQueryError
        error={list.error}
        title={t`Couldn’t load connected accounts`}
        retry={() => void list.refetch()}
        retrying={list.isFetching}
      />
    ) : (
      <Notice>
        <Trans>Loading connected apps…</Trans>
      </Notice>
    );
  const workspaceName = (c: Connection) =>
    c.workspace ? <bdi dir="auto">{c.workspace.name}</bdi> : t`All workspaces you can open`;
  const connectedDate = (c: Connection) =>
    preview
      ? format.date(new Date(c.connectedAt), { year: 'numeric', month: 'short', day: 'numeric' })
      : shortDate(c.connectedAt);
  const appName = (c: Connection) =>
    preview && c.cliMachineName !== undefined
      ? t`Retainer CLI on ${isolate(c.cliMachineName)}`
      : preview
        ? isolate(c.app.name)
        : c.app.name;
  const disconnectLabel = (c: Connection) => {
    const name = appName(c);
    if (!c.workspace) return t`Disconnect ${name}`;
    const workspace = isolate(c.workspace.name);
    const person = isolate(c.person.name || c.person.email);
    return t`Disconnect ${name} for ${person} in ${workspace}`;
  };
  const action = (c: Connection) => (
    <Button
      size="small"
      variant="ghost"
      touch={preview}
      disabled={blocked}
      aria-label={preview ? disconnectLabel(c) : undefined}
      onClick={(event) => {
        opener.current = event.currentTarget;
        setEnding(c);
      }}
    >
      <Trans>Disconnect</Trans>
    </Button>
  );
  return (
    <div ref={region} tabIndex={-1} className="outline-none">
      {error ? (
        <Notice error onDismiss={preview ? undefined : () => setError(null)}>
          <p>{accountFailureMessage(i18n, preview, error)}</p>
          <AccountFailureDetails failure={error} />
          {preview ? (
            <Button
              touch
              size="small"
              className="mt-2"
              disabled={list.isFetching}
              onClick={async () => {
                const refreshed = await list.refetch();
                if (refreshed.isSuccess) setError(null);
              }}
            >
              <Trans>Reload list</Trans>
            </Button>
          ) : null}
        </Notice>
      ) : null}
      {preview && list.isError ? (
        <LocalizedQueryError
          error={list.error}
          title={t`Couldn’t load connected accounts`}
          retry={() => void list.refetch()}
          retrying={list.isFetching}
        />
      ) : null}
      {list.data.length === 0 ? (
        workspaceId ? (
          <p className="text-sm text-muted-foreground">
            <Trans>No connected apps</Trans>
          </p>
        ) : (
          <Empty
            title={t`No connected apps`}
            description={t`An app such as Claude appears here once someone connects it by signing in.`}
          />
        )
      ) : preview && showWorkspace ? (
        <ul className="divide-y divide-border rounded-lg border border-border">
          {list.data.map((c) => (
            <li
              key={c.id}
              id={`cli-${c.id}`}
              className="flex flex-wrap items-start justify-between gap-2 p-3 text-sm wrap-anywhere"
            >
              <div className="min-w-0 flex-1 basis-48 space-y-1">
                <p className="font-medium">
                  <ConnectionName connection={c} />
                </p>
                <p className="text-muted-foreground">
                  <Trans>Workspace</Trans>{' '}
                  {/* i18n-lint-ignore: visual separator before the workspace name */}·{' '}
                  {workspaceName(c)}
                </p>
                <p>
                  <ConnectionScopes connection={c} />
                </p>
                <p className="text-muted-foreground">
                  <Trans>Connected {connectedDate(c)}</Trans>
                </p>
              </div>
              {action(c)}
            </li>
          ))}
        </ul>
      ) : (
        <Table
          label={preview ? t`Connected apps` : undefined}
          headers={[
            { label: t`App` },
            ...(showWorkspace ? [{ label: t`Workspace` }] : []),
            { label: t`Can` },
            { label: t`Connected` },
            { label: '' },
          ]}
        >
          {list.data.map((c) => (
            <Tr key={c.id}>
              <Td first>
                <span id={`cli-${c.id}`} />
                <ConnectionName connection={c} />
              </Td>
              {showWorkspace ? <Td>{workspaceName(c)}</Td> : null}
              <Td>
                <ConnectionScopes connection={c} />
              </Td>
              <Td>{connectedDate(c)}</Td>
              <Td>{action(c)}</Td>
            </Tr>
          ))}
        </Table>
      )}
      {!workspaceId ? (
        <Muted small>
          <Trans>
            An app can never do more than the person who connected it can do in that workspace.
          </Trans>
        </Muted>
      ) : null}
      <Dialog
        open={ending !== null}
        closeDisabled={disconnect.isPending}
        closeLabel={i18n._(commonMessages.close)}
        onOpenChange={(open) => !open && !disconnect.isPending && setEnding(null)}
        onCloseAutoFocus={(event) => {
          if (preview) {
            event.preventDefault();
            (opener.current?.isConnected && !opener.current.disabled
              ? opener.current
              : region.current
            )?.focus();
          }
        }}
        title={t`Disconnect ${ending ? appName(ending) : ''}?`}
        description={t`It loses access at its next request. To use it again, connect it again from the app.`}
      >
        <Button
          variant="destructive"
          touch={preview}
          disabled={disconnect.isPending}
          onClick={() => ending && disconnect.mutate(ending.id)}
        >
          <Trans>Disconnect</Trans>
        </Button>
      </Dialog>
    </div>
  );
}
