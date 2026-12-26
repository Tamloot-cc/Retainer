import { msg, t } from '@lingui/core/macro';
import type { api } from '../../api/client.js';
import { englishI18n } from '../records/words.js';
import { exaRegistrationId } from './branding.js';
import { stateLabel } from './model.js';

export type ExtensionRun = Awaited<ReturnType<typeof api.extensionRuns>>['runs'][number];

const triggers = new Map([
  ['change', msg`Record change`],
  ['recordButton', msg`Record button`],
  ['schedule', msg`Scheduled`],
  ['job', msg`Background job`],
  ['configure', msg`Configuration`],
  ['install', msg`Installation`],
  ['uninstall', msg`Uninstallation`],
  ['connect', msg`Connection`],
  ['disconnect', msg`Disconnection`],
  ['route', msg`Extension route`],
  ['serverRoute', msg`Server route`],
  ['tool', msg`Tool call`],
]);

const exaFunctions = new Map([
  ['enrich', msg`Enrich company`],
  ['enrichCompanyNow', msg`Enrich company`],
  ['enrichPerson', msg`Enrich person`],
  ['enrichPersonNow', msg`Enrich person`],
  ['backfill', msg`Backfill company details`],
  ['backfillPerson', msg`Backfill people details`],
  ['configure', msg`Suggest destinations`],
  ['setup', msg`Check Exa connection`],
]);

const exaOutcomes = new Map([
  ['matched_shortcut', msg`Found a direct match and submitted enrichment values.`],
  ['matched_linkedin', msg`Matched by LinkedIn profile and submitted enrichment values.`],
  ['matched_model_high', msg`Found a high-confidence match and submitted enrichment values.`],
  ['matched_model_medium', msg`Found a medium-confidence match and submitted enrichment values.`],
  ['no_match', msg`No reliable Exa match was found.`],
  ['no_match_linkedin', msg`Exa found no match for the LinkedIn profile.`],
  ['no_match_model', msg`The model could not confirm a match.`],
  ['no_match_model_unavailable', msg`Couldn’t check the match: the model was unavailable.`],
  ['no_match_model_refused', msg`The model declined to check the match.`],
  ['no_match_model_output', msg`The model returned an unusable match result.`],
  ['no_domain', msg`Skipped because the company has no domain.`],
  ['no_name', msg`Skipped because the person has no name.`],
  ['no_company', msg`Skipped because the person has no company information for the lookup.`],
  ['nothing_to_fill', msg`No mapped fields were eligible to fill.`],
  [
    'no_usable_values',
    msg`Exa matched the record and returned no values for its empty mapped fields.`,
  ],
  ['lookup_changed', msg`Skipped because the record changed during enrichment.`],
  ['record_gone', msg`The record is no longer available.`],
  ['record_deleted', msg`The record was deleted before enrichment could finish.`],
  ['record_merged', msg`The record was merged before enrichment could finish.`],
  ['backfill_page', msg`Finished checking a page of records for newly mapped fields.`],
  ['not_applicable', msg`This run had no applicable records or destination.`],
  ['suggestions_ready', msg`Destination suggestions are ready to review.`],
  [
    'suggestions_ready_without_model',
    msg`Destination suggestions are ready, based on your field names.`,
  ],
  ['binding_unavailable', msg`The enrichment destination is missing.`],
  [
    'schema_binding_conflict',
    msg`The enrichment destination no longer matches your workspace’s fields.`,
  ],
  ['provider_credentials_rejected', msg`Exa rejected the service credentials.`],
  ['provider_not_configured', msg`The Exa service credentials are missing.`],
  ['provider_unavailable', msg`Exa was unavailable.`],
  ['provider_rate_limited', msg`Exa rate limited the request.`],
]);

/** Codes from Retainer itself whose own words would say too little. */
const platformOutcomes = new Map([
  ['extension_upgraded', msg`Stopped because the extension was updated.`],
  ['installation_changed', msg`Stopped because the extension’s settings changed.`],
]);

export const runTriggerLabel = (kind: string, i18n = englishI18n()) => {
  const label = triggers.get(kind);
  return label ? i18n._(label) : stateLabel(kind, i18n);
};

export function runDetails(registrationId: string, run: ExtensionRun, i18n = englishI18n()) {
  const isExa = registrationId === exaRegistrationId;
  const trigger = run.triggerKind && runTriggerLabel(run.triggerKind, i18n);
  const name = isExa && run.functionName ? exaFunctions.get(run.functionName) : undefined;
  const result = run.code
    ? ((isExa ? exaOutcomes.get(run.code) : undefined) ?? platformOutcomes.get(run.code))
    : undefined;
  const title = run.functionName
    ? ((name ? i18n._(name) : undefined) ??
      stateLabel(
        run.functionName
          .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
          .replaceAll('-', ' ')
          .toLowerCase(),
      ))
    : trigger || t(i18n)`Extension run`;
  const outcome = run.code
    ? ((result ? i18n._(result) : undefined) ?? stateLabel(run.code, i18n))
    : isExa && run.functionName === 'setup' && run.status === 'succeeded'
      ? t(i18n)`Exa connection verified.`
      : null;
  return { title, trigger: title === trigger ? null : trigger, outcome };
}
