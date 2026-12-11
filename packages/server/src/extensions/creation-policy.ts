import type { ExtensionManifest } from '@retainer/extension';
import { AppError } from '../errors.js';

const levels = ['never', 'contacted_first', 'everyone'] as const;

export function allowedCreationPolicy(
  ceiling: ExtensionManifest['createPeople'],
  requested: unknown,
) {
  const choice = levels.find((level) => level === requested);
  return choice && levels.indexOf(choice) <= levels.indexOf(ceiling) ? choice : undefined;
}

export function creationPolicy(
  manifest: Pick<ExtensionManifest, 'createPeople'>,
  requested: unknown,
): ExtensionManifest['createPeople'] {
  const ceiling = manifest.createPeople;
  if (requested === undefined) return ceiling;
  const choice = allowedCreationPolicy(ceiling, requested);
  if (choice) return choice;
  throw new AppError(
    422,
    'invalid_settings',
    'Choose a contact creation policy allowed by this release.',
  );
}
