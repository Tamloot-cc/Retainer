import { Trans, useLingui } from '@lingui/react/macro';
import { useId } from 'react';
import { Label, Muted, Notice, SelectMenu } from '../../ui/index.js';
import { OperationFailure } from '../automations/failure.js';
import { type Installation, optionLabel, type Release, useBindingUpdate } from './model.js';

export const asksCreatePeople = (release: Release) =>
  !!release.manifest.settings.createPeople?.options;

/**
 * Who an import may add. It saves on its own, not with the settings form: the
 * server reviews it with the destinations, since it decides what is created there.
 */
export function CreatePeopleSetting({
  installation,
  release,
}: {
  installation: Installation;
  release: Release;
}) {
  const { i18n } = useLingui();
  const describedBy = useId();
  const setting = release.manifest.settings.createPeople;
  const { detail, apply } = useBindingUpdate(installation);
  if (!setting?.options) return null;
  const current = detail.data ?? installation;
  return (
    <div className="flex flex-col gap-2">
      {apply.error ? (
        <Notice error>
          <OperationFailure error={apply.error} />
        </Notice>
      ) : null}
      <Label>
        {setting.label}
        <fieldset
          aria-describedby={describedBy}
          disabled={
            apply.isPending ||
            detail.data?.bindingsRevision === undefined ||
            detail.data.state !== 'active'
          }
        >
          <SelectMenu
            label={setting.label}
            value={String(current.settings.createPeople ?? release.manifest.createPeople)}
            options={setting.options.map((value) => ({
              value,
              label: optionLabel('createPeople', value, i18n),
            }))}
            onChange={(value) => {
              const policy = (['never', 'contacted_first', 'everyone'] as const).find(
                (choice) => choice === value,
              );
              if (policy) apply.mutate({ changes: [], createPeople: policy });
            }}
            fill
          />
        </fieldset>
      </Label>
      <div id={describedBy}>
        {setting.description ? <Muted small>{setting.description} </Muted> : null}
        <Muted small>
          <Trans>Saved as soon as you choose.</Trans>
        </Muted>
      </div>
    </div>
  );
}
