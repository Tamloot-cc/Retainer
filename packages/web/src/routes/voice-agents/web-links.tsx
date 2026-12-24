import { Trans, useLingui } from '@lingui/react/macro';
import type { CustomerWebLink } from '@retainer/sdk';
import { useMutation } from '@tanstack/react-query';
import { api } from '../../api/client.js';
import { Button, CopyButton, Notice } from '../../ui/index.js';
import { linkClass } from '../jobs/decision.js';

const callUrl = (slug: string) => `${window.location.origin}/app/call/${slug}`;

/** The web pages anyone can call it from. */
export function WebLinks({
  id,
  links,
  admin,
  available,
  onChange,
}: {
  id: string;
  links: CustomerWebLink[];
  admin: boolean;
  available: boolean;
  onChange: () => void;
}) {
  const { t } = useLingui();
  const add = useMutation({ mutationFn: () => api.addCustomerWebLink(id), onSuccess: onChange });
  const remove = useMutation({
    mutationFn: (lineId: string) => api.removeCustomerWebLink(id, lineId),
    onSuccess: onChange,
  });
  return (
    <div className="flex flex-col items-start gap-2">
      {links.length > 0 ? (
        <>
          <p>
            <Trans>Anyone with the link can call it.</Trans>
          </p>
          <ul className="flex flex-col gap-2">
            {links.map((link) => (
              <li key={link.id} className="flex flex-wrap items-center gap-2">
                <a
                  dir="ltr"
                  className="text-foreground underline wrap-anywhere"
                  href={callUrl(link.slug)}
                >
                  {callUrl(link.slug)}
                </a>
                <CopyButton
                  className="pointer-coarse:size-11"
                  value={callUrl(link.slug)}
                  label={t`Copy link`}
                />
                {admin && (
                  <button
                    type="button"
                    className={linkClass}
                    disabled={remove.isPending}
                    onClick={() => remove.mutate(link.id)}
                  >
                    <Trans>Remove link</Trans>
                  </button>
                )}
              </li>
            ))}
          </ul>
        </>
      ) : (
        <p>
          <Trans>Off. </Trans>
          {available
            ? t`With a link, anyone can call it from a browser.`
            : t`An operator must set up voice and bot protection first.`}
        </p>
      )}
      {available && admin ? (
        <Button touch disabled={add.isPending} onClick={() => add.mutate()}>
          <Trans>Add web link</Trans>
        </Button>
      ) : null}
      {(add.error || remove.error) && (
        <Notice
          error
        >{t`Couldn’t confirm the web link update. Reload to check the current link.`}</Notice>
      )}
    </div>
  );
}
