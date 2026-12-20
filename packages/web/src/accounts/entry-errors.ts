import type { I18n, MessageDescriptor } from '@lingui/core';
import { msg } from '@lingui/core/macro';
import { RetainerApiError } from '@retainer/sdk';

export type EntryFailure = { error: Error; message: MessageDescriptor };

export const entryMessages = {
  signOut: msg`Could not sign out. Check whether you are still signed in before trying again.`,
  session: msg`Could not check your session. Reload the page to try again.`,
  openWorkspace: msg`Could not open the workspace. Reload the page to try again.`,
  createWorkspace: msg`Could not confirm that the workspace was created. Reload the page to check before creating another.`,
  renameWorkspace: msg`Could not confirm the new name. Reload the page to check it.`,
  proposeTemplate: msg`Could not confirm the template proposal. Reload the page to check it.`,
  decideSchema: msg`Could not confirm the decision. Reload the page to check the proposal status.`,
  workspaceNameRequired: msg`Enter a workspace name.`,
  acceptInvitation: msg`Could not confirm that the invitation was accepted. Reload the page to check your access.`,
  loadInvitation: msg`Could not load the invitation. Check the link or ask for a new invitation.`,
};

export function entryFailure(i18n: I18n, preview: boolean, failure: EntryFailure): string {
  if (!preview) return failure.error.message;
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
        return i18n._(
          msg`The workspace was not created. Check the name and selected template, then try again.`,
        );
      if (failure.message === entryMessages.renameWorkspace)
        return i18n._(msg`The name was not saved. Enter a valid workspace name.`);
      if (failure.message === entryMessages.proposeTemplate)
        return i18n._(msg`The template was not proposed. Choose an available template.`);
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
        return i18n._(
          msg`You no longer have permission to manage this workspace's schema. Ask a workspace admin for help.`,
        );
    }
    if (failure.message === entryMessages.acceptInvitation) {
      if (failure.error.status === 403)
        return i18n._(
          msg`Use the account for the invited email address to accept this invitation.`,
        );
      if (failure.error.status === 404)
        return i18n._(msg`This invitation has expired or was withdrawn. Ask for a new invitation.`);
    }
    if (failure.error.status === 403)
      return i18n._(msg`You don’t have access to this information.`);
  }
  return i18n._(failure.message);
}
