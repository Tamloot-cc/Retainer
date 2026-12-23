import { Trans, useLingui } from '@lingui/react/macro';
import { RESEND_INBOX_REGISTRATION_ID } from '@retainer/shared';
import { skipToken, useMutation, useQuery } from '@tanstack/react-query';
import { Mail } from 'lucide-react';
import { useEffect, useId, useState } from 'react';
import { api, canMutate, useWorkspace } from '../../api/client.js';
import { Button, CopyButton, Input, Loading, Muted, Notice, Row, Stack } from '../../ui/index.js';
import { OperationFailure } from '../automations/failure.js';
import { QueryError, useDebounced } from '../state.js';
import { type Installation, useRefreshExtensions } from './model.js';
import { ExtensionCard } from './surface.js';

/** The setting this file renders in place of the generic field (Resend Inbox spec §11). */
export const inboxAddressSetting = (registration: string) =>
  registration === RESEND_INBOX_REGISTRATION_ID ? 'address' : undefined;

/** The name before the domain, checked as it is typed. Reports the full address. */
export function InboxAddressField({ onChange }: { onChange: (address: string) => void }) {
  const { t } = useLingui();
  const { session } = useWorkspace();
  const id = useId();
  const [typed, setTyped] = useState<string>();
  const checkKey = ['inbox-address', session.workspace.id];
  const suggestion = useQuery({
    queryKey: checkKey,
    queryFn: ({ signal }) => api.checkInboxAddress(undefined, signal),
    // A late answer must not replace what is in the field.
    refetchOnWindowFocus: false,
  });
  const domain = suggestion.data?.domain;
  const suggested = suggestion.data?.address?.split('@')[0] ?? '';
  const name = (typed ?? suggested).trim().toLowerCase();
  const settled = useDebounced(name, 400);
  const check = useQuery({
    queryKey: [...checkKey, settled],
    queryFn:
      domain && settled && settled !== suggested
        ? ({ signal }) => api.checkInboxAddress(settled, signal)
        : skipToken,
    staleTime: 0,
    refetchOnWindowFocus: false,
  });
  const address = domain && name ? `${name}@${domain}` : '';
  // biome-ignore lint/correctness/useExhaustiveDependencies: reports each new address once
  useEffect(() => onChange(address), [address]);
  if (suggestion.error)
    return (
      <QueryError
        error={suggestion.error}
        title={t`Couldn’t load the email domain`}
        retry={() => void suggestion.refetch()}
        retrying={suggestion.isFetching}
      />
    );
  if (!domain)
    return (
      <Loading>
        <Trans>Loading the email domain…</Trans>
      </Loading>
    );
  // The server has already checked its own suggestion.
  const answer = name === suggested ? suggestion.data : settled === name ? check.data : undefined;
  const refused = !!answer && !answer.available;
  return (
    <div className="flex min-w-0 flex-col gap-1.5">
      <label htmlFor={id} className="text-sm font-medium">
        <Trans>Email address (required)</Trans>
      </label>
      {/* An address reads left to right in every language. */}
      <div dir="ltr" className="flex min-w-0 max-w-lg items-center gap-1.5">
        <Input
          id={id}
          value={typed ?? suggested}
          required
          maxLength={64}
          // i18n-lint-ignore: an example address name, which is Latin letters in every language
          placeholder="acme"
          autoComplete="off"
          autoCapitalize="none"
          spellCheck={false}
          aria-invalid={refused}
          aria-describedby={`${id}-domain ${id}-status ${id}-note`}
          onChange={(event) => setTyped(event.target.value)}
        />
        <span id={`${id}-domain`} className="shrink-0 text-sm text-muted-foreground">
          @{domain}
        </span>
      </div>
      <p
        id={`${id}-status`}
        role="status"
        className={refused ? 'min-h-5 text-sm text-destructive' : 'min-h-5 text-sm'}
      >
        {!name
          ? null
          : check.error && settled === name
            ? t`Couldn’t check this name. You can still try to save it.`
            : !answer
              ? t`Checking…`
              : answer.available
                ? t`Available`
                : answer.reason === 'invalid'
                  ? t`Use 3 to 64 characters: a-z, 0-9, and single dots or hyphens between them.`
                  : t`Not available`}
      </p>
      <Muted small>
        <span id={`${id}-note`}>
          <Trans>This address can’t be changed later.</Trans>
        </span>
      </Muted>
    </div>
  );
}

/** The address a workspace already has, shown when it installs the extension again. */
export function FixedInboxAddress({ address }: { address: string }) {
  return (
    <div className="flex min-w-0 flex-col gap-1.5">
      <p className="text-sm font-medium">
        <Trans>Email address</Trans>
      </p>
      <Address address={address} />
      <Muted small>
        <Trans>This workspace keeps the address it had. It can’t be changed.</Trans>
      </Muted>
    </div>
  );
}

const Address = ({ address }: { address: string }) => (
  <p className="text-sm [overflow-wrap:anywhere]">
    <bdi dir="ltr">{address}</bdi>
  </p>
);

/** Overview card for every member. After Resend refused the address, an admin picks another here. */
export function InboxAddressCard({ installation }: { installation: Installation }) {
  const { t } = useLingui();
  const { session } = useWorkspace();
  const refresh = useRefreshExtensions();
  const [address, setAddress] = useState('');
  const save = useMutation({
    mutationFn: () =>
      api.updateExtensionSettings(installation.id, {
        expectedRevision: installation.settingsRevision,
        settings: { ...installation.settings, address },
      }),
    onSuccess: refresh,
  });
  const current = installation.settings.address;
  if (typeof current !== 'string') return null;
  if (installation.lastError !== 'address_taken')
    return (
      <ExtensionCard title={t`Email address`} icon={Mail}>
        <Row>
          <Address address={current} />
          <CopyButton value={current} label={t`Copy email address`} iconOnly />
        </Row>
        {['installing', 'setup_failed'].includes(installation.state) ||
        (installation.state === 'disabled' &&
          installation.connectionHealth === 'needs_reconnect') ? (
          <Muted small>
            <Trans>It receives mail once setup finishes.</Trans>
          </Muted>
        ) : null}
      </ExtensionCard>
    );
  return (
    <ExtensionCard title={t`Email address`} icon={Mail}>
      <Stack>
        <p className="text-sm">
          <bdi dir="ltr">{current}</bdi> <Trans>is already in use at the email provider.</Trans>{' '}
          {canMutate(session, 'admin') ? (
            <Trans>Choose another name to finish setup.</Trans>
          ) : (
            <Trans>A workspace admin can choose another name.</Trans>
          )}
        </p>
        {canMutate(session, 'admin') ? (
          <form
            onSubmit={(event) => {
              event.preventDefault();
              if (address && !save.isPending) save.mutate();
            }}
          >
            <Stack>
              <InboxAddressField onChange={setAddress} />
              {save.error ? (
                <Notice error>
                  <OperationFailure error={save.error} />
                </Notice>
              ) : null}
              <Row>
                <Button type="submit" variant="primary" disabled={!address || save.isPending}>
                  {save.isPending ? t`Saving…` : t`Save address`}
                </Button>
              </Row>
            </Stack>
          </form>
        ) : null}
      </Stack>
    </ExtensionCard>
  );
}
