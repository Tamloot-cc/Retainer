import type { I18n, MessageDescriptor } from '@lingui/core';
import { msg } from '@lingui/core/macro';
import { RetainerApiError } from '@retainer/sdk';

export type EntryFailure = { error: Error; message: MessageDescriptor };

export const entryMessages = {
  signOut: msg`Couldn’t sign out. Try again.`,
  session: msg`Couldn’t check your sign-in. Reload to try again.`,
  openWorkspace: msg`Couldn’t open the workspace. Reload to try again.`,
  createWorkspace: msg`The workspace may have been created. Reload to check before creating another.`,
  renameWorkspace: msg`Couldn’t save. Reload and try again.`,
  proposeTemplate: msg`The template may have been added. Reload to check.`,
  decideSchema: msg`Couldn’t confirm your decision. Reload to check.`,
  workspaceNameRequired: msg`Enter a workspace name.`,
  acceptInvitation: msg`You may have joined already. Reload to check.`,
  loadInvitation: msg`Couldn’t load the invitation. Check the link or ask for a new one.`,
};

export function entryFailure(i18n: I18n, failure: EntryFailure): string {
  if (failure.error instanceof RetainerApiError) {
    if (failure.error.status === 401) return i18n._(msg`Sign in to continue.`);
    if (failure.error.code === 'limit_reached') {
      if (failure.error.details?.kind === 'workspaces')
        return i18n._(
          msg`This organization has reached its workspace limit. Ask an organization admin for help.`,
        );
      if (failure.error.details?.kind === 'members')
        return i18n._(
          msg`This organization has reached its member limit. Ask an organization admin for help.`,
        );
    }
    if (failure.error.status === 400 && failure.error.code === 'invalid_request') {
      if (failure.message === entryMessages.createWorkspace)
        return i18n._(msg`Couldn’t create the workspace. Check the name and template.`);
      if (failure.message === entryMessages.renameWorkspace)
        return i18n._(msg`Enter a valid workspace name.`);
      if (failure.message === entryMessages.proposeTemplate)
        return i18n._(msg`Choose an available template.`);
    }
    if (failure.error.status === 403) {
      if (failure.message === entryMessages.createWorkspace)
        return i18n._(msg`Ask an owner or admin of your organization to create workspaces.`);
      if (failure.message === entryMessages.renameWorkspace)
        return i18n._(msg`Only a workspace admin can rename it.`);
      if (
        failure.message === entryMessages.proposeTemplate ||
        failure.message === entryMessages.decideSchema
      )
        return i18n._(msg`Only a workspace admin can do this.`);
    }
    if (failure.message === entryMessages.acceptInvitation) {
      if (failure.error.status === 403)
        return i18n._(msg`Sign in with the invited email address to accept.`);
      if (failure.error.status === 404)
        return i18n._(msg`This invitation expired or was withdrawn. Ask for a new one.`);
    }
    if (failure.error.status === 403)
      return i18n._(msg`You don’t have access to this information.`);
  }
  return i18n._(failure.message);
}
