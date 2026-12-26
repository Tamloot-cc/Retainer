import type { I18n } from '@lingui/core';
import { msg, t as translate } from '@lingui/core/macro';
import type { Actor } from '@retainer/shared';
import { isolate } from '../locales/format.js';

export const actorWords = {
  agent: msg`agent`,
  user: msg`user`,
  integration: msg`integration`,
  system: msg`system`,
};
/** Holds an ID a machine made, such as a UUID or an account ID: never shown to a reader. */
const holdsId = (text: string) =>
  /[0-9a-f]{8}-[0-9a-f]{4}-/i.test(text) ||
  !!text.match(/[a-z0-9]{20,}/gi)?.some((run) => /\d/.test(run));
/**
 * An actor's name, or what kind of actor it is when only an ID is known. A name
 * can hold an ID too: the workspace agent of an unnamed key is named after it.
 */
export const actorName = (actor: Actor, i18n: I18n) => {
  const name = actor.name || actor.id;
  return holdsId(name) ? i18n._(actorWords[actor.type]) : name;
};
/** Who acted and through what, as plain text. */
export function actorLabel(actor: Actor, i18n: I18n) {
  const name = actorName(actor, i18n);
  return actor.via && !holdsId(actor.via)
    ? translate(i18n)`${isolate(name)}, through ${isolate(actor.via)}`
    : name;
}
