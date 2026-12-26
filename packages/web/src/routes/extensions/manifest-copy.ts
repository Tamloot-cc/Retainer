import type { I18n, MessageDescriptor } from '@lingui/core';
import { msg } from '@lingui/core/macro';
import { type ExtensionManifest, TAMLOOT_REGISTRATION_ID } from '@retainer/extension';

/**
 * A manifest is written in English and carries no translations. These are
 * looked up by the English text, so a release that words something differently
 * shows its own words instead of a stale translation.
 */
type Copy = {
  text: Record<string, MessageDescriptor>;
  /** What each option of a setting means, for a choice too important for a menu. */
  options: Record<string, Record<string, { label: MessageDescriptor; hint: MessageDescriptor }>>;
};

const tamloot: Copy = {
  text: {
    'Share each connected member’s completed Tamloot meetings and tasks with this workspace.': msg`Share each connected member’s completed Tamloot meetings and tasks with this workspace.`,
    'Allow members to share Tamloot meetings with this workspace': msg`Allow members to share Tamloot meetings with this workspace`,
    'Everyone in this workspace can read imported meetings, notes, participants and tasks.': msg`Everyone in this workspace can read imported meetings, notes, participants and tasks.`,
    'Which meetings to import': msg`Which meetings to import`,
    'When a meeting is deleted in Tamloot': msg`When a meeting is deleted in Tamloot`,
    'Tamloot read-only API key': msg`Tamloot read-only API key`,
    'Create a read-only key in Tamloot Settings → API keys.': msg`Create a read-only key in Tamloot Settings → API keys.`,
    'Days of history': msg`Days of history`,
    'How far back to import. With 0, only meetings from now on are imported.': msg`How far back to import. With 0, only meetings from now on are imported.`,
    'No meetings to import yet. Record a meeting with Tamloot and it shows up here a few minutes after it ends.': msg`No meetings to import yet. Record a meeting with Tamloot and it shows up here a few minutes after it ends.`,
    'Open Tamloot': msg`Open Tamloot`,
    Meetings: msg`Meetings`,
    'Completed Tamloot meetings with notes and participants.': msg`Completed Tamloot meetings with notes and participants.`,
    Tasks: msg`Tasks`,
    'Action items from Tamloot meetings.': msg`Action items from Tamloot meetings.`,
    Title: msg`Title`,
    'The action item, in a short sentence.': msg`The action item, in a short sentence.`,
    Status: msg`Status`,
    'Whether the action item is open or done.': msg`Whether the action item is open or done.`,
    Person: msg`Person`,
    'The contact associated with the action item.': msg`The contact associated with the action item.`,
    People: msg`People`,
    'Match and optionally create meeting participants, by email address and then by phone.': msg`Match and optionally create meeting participants, by email address and then by phone.`,
    Name: msg`Name`,
    "A meeting participant's full name.": msg`A meeting participant's full name.`,
    Emails: msg`Emails`,
    "A meeting participant's email addresses, used to match them to a person.": msg`A meeting participant's email addresses, used to match them to a person.`,
    Phones: msg`Phones`,
    "A meeting participant's phone numbers, used to match them to a person when no email does.": msg`A meeting participant's phone numbers, used to match them to a person when no email does.`,
  },
  options: {
    createPeople: {
      everyone: {
        label: msg`All meetings, and add new people`,
        hint: msg`Participants who aren’t in this workspace yet are added.`,
      },
      never: {
        label: msg`All meetings, without adding people`,
        hint: msg`Participants are linked only if they’re already in this workspace.`,
      },
      known_only: {
        label: msg`Only meetings with people you already have`,
        hint: msg`Nobody is added. If you add someone later, their skipped meetings are imported then.`,
      },
    },
  },
};

const copies = new Map<string, Copy>([[TAMLOOT_REGISTRATION_ID, tamloot]]);

/** One of an extension's own words in the reader's language, or as it was written. */
export function extensionText(registrationId: string, text: string, i18n: I18n) {
  const copy = copies.get(registrationId)?.text;
  const message = copy && Object.hasOwn(copy, text) ? copy[text] : undefined;
  return message ? i18n._(message) : text;
}

/** Each option of a setting in plain words, when all of them are explained. */
export function explainedOptions(
  registrationId: string,
  setting: string,
  options: readonly string[],
  i18n: I18n,
) {
  const copy = copies.get(registrationId)?.options[setting];
  const explained = options.flatMap((value) => {
    const words = copy?.[value];
    return words ? [{ value, label: i18n._(words.label), hint: i18n._(words.hint) }] : [];
  });
  return explained.length === options.length ? explained : undefined;
}

/**
 * The manifest with the words people read in their language. What an install
 * would create (`create`) stays as written: those become the workspace's labels.
 */
export function localizedManifest(manifest: ExtensionManifest, i18n: I18n): ExtensionManifest {
  if (!copies.has(manifest.universalId)) return manifest;
  const text = (value: string) => extensionText(manifest.universalId, value, i18n);
  const words = <T extends { label: string; description?: string | undefined }>(entry: T): T => ({
    ...entry,
    label: text(entry.label),
    ...(entry.description ? { description: text(entry.description) } : {}),
  });
  return {
    ...manifest,
    description: text(manifest.description),
    settings: Object.fromEntries(
      Object.entries(manifest.settings).map(([key, setting]) => [key, words(setting)]),
    ),
    ...(manifest.bindings
      ? {
          bindings: manifest.bindings.map((binding) => ({
            ...words(binding),
            fields: binding.fields.map(words),
          })),
        }
      : {}),
    ...(manifest.gettingStarted
      ? {
          gettingStarted: {
            ...manifest.gettingStarted,
            text: text(manifest.gettingStarted.text),
            linkLabel: text(manifest.gettingStarted.linkLabel),
          },
        }
      : {}),
  };
}
