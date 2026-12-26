import { Trans, useLingui } from '@lingui/react/macro';
import type { ExtensionInstallation, ExtensionManifest } from '@retainer/extension';
import { Checkbox, Input, Label, Muted, Radio, SelectMenu } from '../../ui/index.js';
import { explainedOptions } from './manifest-copy.js';
import { optionLabel } from './model.js';

type Installation = ExtensionInstallation;
type Release = { manifest: Pick<ExtensionManifest, 'name' | 'settings'> };
type Settings = Installation['settings'];

export function SettingFields({
  release,
  values,
  secrets,
  onChange,
  onSecret,
  existing,
  references,
  allowConnectionEdit = false,
  allowNewCredentials = false,
  providedSecrets = [],
  level = 'installation',
  connectionSecrets,
  providedLabel = 'Provided for approval',
  omitSecrets = false,
  omitSettings = [],
  onlyKeys,
  registrationId,
  paused = [],
}: {
  release: Release;
  values: Settings;
  secrets: Record<string, string>;
  onChange: (key: string, value: string | boolean | number) => void;
  onSecret: (key: string, value: string) => void;
  existing?: Installation;
  references: Record<string, string>;
  allowConnectionEdit?: boolean;
  allowNewCredentials?: boolean;
  providedSecrets?: string[];
  level?: 'installation' | 'connection';
  connectionSecrets?: string[];
  providedLabel?: string;
  /** Only the non-secret settings, as beside an OAuth connect button. */
  omitSecrets?: boolean;
  omitSettings?: readonly string[];
  onlyKeys?: string[];
  /** Whose options to explain in place, when Retainer has words for them. */
  registrationId?: string;
  /** Settings that can't change now, such as while setup runs. */
  paused?: readonly string[];
}) {
  const { t, i18n } = useLingui();
  const presence = connectionSecrets
    ? Object.fromEntries(connectionSecrets.map((name) => [name, true]))
    : existing?.secrets;
  return (
    <>
      {Object.entries(release.manifest.settings)
        .filter(
          ([key, definition]) =>
            (!onlyKeys || onlyKeys.includes(key)) &&
            !omitSettings.includes(key) &&
            !definition.generated &&
            !(omitSecrets && definition.secret) &&
            (definition.level ?? 'installation') === level,
        )
        .map(([key, definition]) => {
          const locked =
            !!existing &&
            !allowConnectionEdit &&
            (definition.secret || definition.reconnect) &&
            !(
              allowNewCredentials &&
              (definition.secret ? !presence?.[key] : !Object.hasOwn(existing.settings, key))
            );
          // A field that starts filled in has nothing left to require.
          const prefilled =
            definition.default !== undefined &&
            (!!definition.options || definition.type === 'number');
          const caption =
            definition.required && !prefilled
              ? t`${definition.label} (required)`
              : definition.label;
          const details =
            definition.description || locked ? (
              <span className="flex flex-col gap-1 font-normal">
                {definition.description ? <Muted small>{definition.description}</Muted> : null}
                {locked ? (
                  <Muted small>
                    <Trans>Use Reconnect to change credentials or account settings.</Trans>
                  </Muted>
                ) : null}
              </span>
            ) : null;
          if (!definition.secret && !definition.options && definition.type === 'boolean')
            return (
              <Checkbox
                key={key}
                variant="card"
                checked={values[key] === true}
                required={definition.consent}
                disabled={locked}
                onChange={(event) => onChange(key, event.target.checked)}
                label={caption}
                description={details}
              />
            );
          const explained =
            registrationId && definition.options
              ? explainedOptions(registrationId, key, definition.options, i18n)
              : undefined;
          if (explained)
            return (
              <fieldset
                key={key}
                disabled={locked || paused.includes(key)}
                className="flex min-w-0 flex-col gap-2"
              >
                <legend className="mb-2 text-sm font-medium">{caption}</legend>
                {explained.map((option) => (
                  <Radio
                    key={option.value}
                    variant="option"
                    name={key}
                    value={option.value}
                    checked={values[key] === option.value}
                    onChange={() => onChange(key, option.value)}
                    label={option.label}
                    description={option.hint}
                  />
                ))}
              </fieldset>
            );
          return (
            <Label key={key}>
              {caption}
              {definition.secret ? (
                <Input
                  type="password"
                  autoComplete="new-password"
                  value={secrets[key] ?? ''}
                  disabled={locked}
                  required={
                    definition.required &&
                    !presence?.[key] &&
                    !references[key] &&
                    !providedSecrets.includes(key)
                  }
                  placeholder={
                    presence?.[key]
                      ? t`Connected`
                      : references[key] || providedSecrets.includes(key)
                        ? providedLabel
                        : ''
                  }
                  onChange={(e) => onSecret(key, e.target.value)}
                />
              ) : definition.options ? (
                <fieldset disabled={locked || paused.includes(key)} className="max-w-sm">
                  <SelectMenu
                    label={definition.label}
                    value={typeof values[key] === 'string' ? String(values[key]) : null}
                    options={definition.options.map((value) => ({
                      value,
                      label: optionLabel(key, value, i18n),
                    }))}
                    onChange={(value) => onChange(key, value)}
                    fill
                  />
                </fieldset>
              ) : definition.type === 'number' ? (
                <span className="w-24">
                  <Input
                    type="number"
                    inputMode="numeric"
                    min={definition.range?.min}
                    max={definition.range?.max}
                    value={Number.isNaN(values[key]) ? '' : String(values[key] ?? '')}
                    disabled={locked}
                    required={definition.required}
                    onChange={(e) => onChange(key, e.target.valueAsNumber)}
                  />
                </span>
              ) : (
                <Input
                  value={String(values[key] ?? '')}
                  disabled={locked}
                  required={definition.required}
                  onChange={(e) => onChange(key, e.target.value)}
                />
              )}
              {details}
            </Label>
          );
        })}
    </>
  );
}
