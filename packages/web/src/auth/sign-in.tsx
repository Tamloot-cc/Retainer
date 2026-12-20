import { Trans, useLingui } from '@lingui/react/macro';
import { RetainerApiError } from '@retainer/sdk';
import type { Session } from '@retainer/shared';
import { type FormEvent, useState } from 'react';
import { api } from '../api/client.js';
import { useUiLanguage } from '../locales/context.js';
import { Button, Input, Label, Muted, Notice, SignInFrame, Stack } from '../ui/index.js';
export function SignIn({ onSession }: { onSession: (session: Session) => void }) {
  const { t } = useLingui();
  const { preview } = useUiLanguage();
  const [error, setError] = useState<Error | null>(null),
    [busy, setBusy] = useState(false);
  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const form = e.currentTarget;
    const input = form.elements.namedItem('key') as HTMLInputElement;
    let key = input.value.trim();
    input.value = '';
    setBusy(true);
    setError(null);
    try {
      const request = api.signIn(key);
      key = '';
      onSession(await request);
    } catch (e) {
      setError(e as Error);
    } finally {
      setBusy(false);
    }
  }
  return (
    <SignInFrame>
      <form method="post" onSubmit={(e) => void submit(e)}>
        <Stack>
          <Label htmlFor="key">
            <Trans>Personal API key</Trans>
            <Input
              dir="ltr"
              className={preview ? 'pointer-coarse:min-h-11' : undefined}
              aria-invalid={
                error instanceof RetainerApiError && error.status === 401 ? true : undefined
              }
              aria-describedby={error ? 'key-error' : undefined}
              id="key"
              name="key"
              type="password"
              autoComplete="off"
              required
              autoFocus
              disabled={busy}
            />
          </Label>
          {error ? (
            <div id="key-error">
              <Notice error>
                {!preview
                  ? error.message
                  : error instanceof RetainerApiError && error.status === 401
                    ? t`This API key is unknown or revoked. Enter a valid personal API key.`
                    : t`Could not sign in. Check your connection and enter your key again.`}
              </Notice>
            </div>
          ) : null}
          <Button type="submit" variant="primary" touch={preview} disabled={busy}>
            {busy ? t`Signing in…` : t`Sign in`}
          </Button>
          <Muted>
            <Trans>
              Your operator can issue a personal user key. It is never saved in browser storage.
            </Trans>
          </Muted>
        </Stack>
      </form>
    </SignInFrame>
  );
}
