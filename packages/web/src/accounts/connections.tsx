import { Trans, useLingui } from '@lingui/react/macro';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import { account as accountApi, type Connection } from '../api/account.js';
import { readWithStaleData } from '../api/read-errors.js';
import { isolate } from '../locales/format.js';
import { failedToLoad, QueryError } from '../routes/state.js';
import { Button, Dialog, Empty, Muted, Notice, Table, Td, Tr } from '../ui/index.js';
import { commonMessages } from '../ui/messages.js';
import {
  type AccountFailure,
  AccountFailureNotice,
  accountFailures,
  focusOpener,
} from './account-errors.js';
import { localizedAppScope, useShortDate } from './format.js';
import { TrustSwitch } from './trust.js';

function ConnectionName({ connection: c }: { connection: Connection }) {
  if (c.cliMachineName !== undefined) {
    return (
      <Trans>
        Retainer CLI on <bdi dir="auto">{c.cliMachineName}</bdi>
      </Trans>
    );
  }
  if (c.deviceName) {
    return (
      <Trans>
        <bdi dir="auto">{c.app.name}</bdi> on <bdi dir="auto">{c.deviceName}</bdi> for{' '}
        <bdi dir={c.person.name ? 'auto' : 'ltr'}>{c.person.name || c.person.email}</bdi>
      </Trans>
    );
  }
  return c.workspace ? (
    <Trans>
      <bdi dir="auto">{c.app.name}</bdi> for{' '}
      <bdi dir={c.person.name ? 'auto' : 'ltr'}>{c.person.name || c.person.email}</bdi>
    </Trans>
  ) : (
    <bdi dir="auto">{c.app.name}</bdi>
  );
}

function ConnectionScopes({ connection: c }: { connection: Connection }) {
  const { t, i18n } = useLingui();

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
  return new Intl.ListFormat(i18n.locale).format(scopes);
}

const usedAt = (c: Connection) => c.lastUsedAt ?? c.connectedAt;

/** One group per app, and in both the most recently used first. */
export function groupByApp(connections: Connection[]) {
  const groups = new Map<string, Connection[]>();
  for (const c of [...connections].sort((a, b) => usedAt(b).localeCompare(usedAt(a)))) {
    // An app names itself, so its name alone never joins the CLI's group.
    const key = c.cliMachineName !== undefined ? 'cli' : `app:${c.app.name}`;
    const group = groups.get(key);
    if (group) group.push(c);
    else groups.set(key, [c]);
  }
  return [...groups].map(([key, connections]) => ({ key, connections }));
}

const samePermissions = (a: Connection, b: Connection) =>
  a.recorderSchedule === b.recorderSchedule &&
  a.recorderLinkedIn === b.recorderLinkedIn &&
  a.scopes.length === b.scopes.length &&
  a.scopes.every((scope) => b.scopes.includes(scope));

/**
 * Apps people connected through sign-in, such as "Claude for Dana" (accounts
 * spec 5.1): in a workspace's Settings for its admins, and in Your account
 * for the person who connected them. Disconnecting ends the app's access at
 * its next request.
 */
export function ConnectedApps({
  workspaceId,
  me,
  showWorkspace = false,
  onConnectionsLoaded,
}: {
  /** One workspace's apps; without it, the signed-in person's own everywhere. */
  workspaceId?: string;
  /** With `workspaceId`: the signed-in person, who alone can let their own apps act for them. */
  me?: string;
  showWorkspace?: boolean;
  onConnectionsLoaded?: (connections: Connection[]) => void;
}) {
  const { t, i18n } = useLingui();

  const shortDate = useShortDate();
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
      return readWithStaleData(context, read);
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
  const blocked = disconnect.isPending || error !== null || list.isError;
  const loadFailure = (error: Error) => (
    <QueryError
      error={error}
      title={t`Couldn’t load connected accounts`}
      retry={() => void list.refetch()}
      retrying={list.isFetching}
    />
  );
  if (!list.data)
    return failedToLoad(list) ? (
      loadFailure(list.error)
    ) : (
      <Notice>
        <Trans>Loading connected apps…</Trans>
      </Notice>
    );
  const workspaceName = (c: Connection) =>
    c.workspace ? <bdi dir="auto">{c.workspace.name}</bdi> : t`All workspaces you can open`;
  const connectedDate = (c: Connection) => shortDate(c.connectedAt);
  const appName = (c: Connection) => {
    const app = isolate(c.app.name);
    const device = isolate(c.deviceName ?? '');
    return c.cliMachineName !== undefined
      ? t`Retainer CLI on ${isolate(c.cliMachineName)}`
      : c.deviceName
        ? t`${app} on ${device}`
        : app;
  };
  const disconnectLabel = (c: Connection) => {
    const name = appName(c);
    if (!c.workspace) return t`Disconnect ${name}`;
    const workspace = isolate(c.workspace.name);
    const person = isolate(c.person.name || c.person.email);
    return t`Disconnect ${name} for ${person} in ${workspace}`;
  };
  const trust = (c: Connection) =>
    c.trusted === undefined ? null : (
      <TrustSwitch
        trusted={c.trusted}
        target={{ kind: 'connection', id: c.id }}
        name={appName(c)}
        canTurnOn={!workspaceId || c.person.id === me}
        disabled={blocked}
        save={(on, proof) => accountApi.trustConnection(c.id, on, proof)}
        onSaved={() => client.invalidateQueries({ queryKey: ['account', 'connections'] })}
      />
    );
  const action = (c: Connection) => (
    <Button
      size="small"
      variant="ghost"
      touch={true}
      disabled={blocked}
      aria-label={disconnectLabel(c)}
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
        <AccountFailureNotice failure={error} onDismiss={undefined}>
          {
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
          }
        </AccountFailureNotice>
      ) : null}
      {list.isError ? loadFailure(list.error) : null}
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
      ) : showWorkspace ? (
        <div className="space-y-3">
          {groupByApp(list.data).map(({ key, connections }) => {
            const [first] = connections;
            if (!first) return null;
            const shared = connections.every((c) => samePermissions(c, first));
            return (
              <section key={key} className="rounded-lg border border-border text-sm">
                <div className="space-y-1 border-b border-border p-3 wrap-anywhere">
                  <h3 className="font-medium">
                    {first.cliMachineName !== undefined ? (
                      <Trans>Retainer CLI</Trans>
                    ) : (
                      <bdi dir="auto">{first.app.name}</bdi>
                    )}
                  </h3>
                  {shared ? (
                    <p className="text-muted-foreground">
                      <ConnectionScopes connection={first} />
                    </p>
                  ) : null}
                </div>
                <ul className="divide-y divide-border">
                  {connections.map((c) => {
                    const device = c.cliMachineName ?? c.deviceName;
                    return (
                      <li
                        key={c.id}
                        id={`cli-${c.id}`}
                        className="flex flex-wrap items-start justify-between gap-2 p-3 wrap-anywhere"
                      >
                        <div className="min-w-0 flex-1 basis-48 space-y-1">
                          <p>{device ? <bdi dir="auto">{device}</bdi> : workspaceName(c)}</p>
                          {device ? (
                            <p className="text-muted-foreground">{workspaceName(c)}</p>
                          ) : null}
                          {shared ? null : (
                            <p>
                              <ConnectionScopes connection={c} />
                            </p>
                          )}
                          <p className="text-muted-foreground">
                            {c.lastUsedAt ? (
                              <>
                                <Trans>Last used {shortDate(c.lastUsedAt)}</Trans>
                                {' · '}
                              </>
                            ) : null}
                            <Trans>Connected {connectedDate(c)}</Trans>
                          </p>
                          {trust(c)}
                        </div>
                        {action(c)}
                      </li>
                    );
                  })}
                </ul>
              </section>
            );
          })}
        </div>
      ) : (
        <Table
          stackOnMobile={true}
          label={t`Connected apps`}
          headers={[
            { label: t`App` },
            { label: t`Can` },
            { label: t`Last used` },
            { label: t`Connected` },
            { label: '' },
          ]}
        >
          {groupByApp(list.data)
            .flatMap(({ connections }) => connections)
            .map((c) => (
              <Tr key={c.id}>
                <Td first>
                  <span id={`cli-${c.id}`} />
                  <ConnectionName connection={c} />
                </Td>
                <Td mobileLabel={t`Can`}>
                  <div className="space-y-2">
                    <ConnectionScopes connection={c} />
                    {trust(c)}
                  </div>
                </Td>
                <Td mobileLabel={t`Last used`}>{c.lastUsedAt ? shortDate(c.lastUsedAt) : '–'}</Td>
                <Td mobileLabel={t`Connected`}>{connectedDate(c)}</Td>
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
          event.preventDefault();
          focusOpener(opener.current, region.current);
        }}
        title={t`Disconnect ${ending ? appName(ending) : ''}?`}
        description={t`It loses access at its next request. To use it again, connect it again from the app.`}
      >
        <Button
          variant="destructive"
          touch={true}
          disabled={disconnect.isPending}
          onClick={() => ending && disconnect.mutate(ending.id)}
        >
          <Trans>Disconnect</Trans>
        </Button>
      </Dialog>
    </div>
  );
}
