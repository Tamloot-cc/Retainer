import type { I18n } from '@lingui/core';
import { msg } from '@lingui/core/macro';
import {
  KEY_ACCESS,
  type KeyAccess,
  keyAccessOf,
  ORGANIZATION_ROLE_DESCRIPTIONS,
  ORGANIZATION_ROLES,
  type OrganizationRole,
  type Scope,
  SIGN_IN_PROVIDER_NAMES,
  type SignInProvider,
  WORKSPACE_ROLE_DESCRIPTIONS,
  WORKSPACE_ROLES,
  type WorkspaceRole,
} from '@retainer/shared';
import { useUiLanguage } from '../locales/context.js';
import { isolate, useUiFormat } from '../locales/format.js';

/** Plain words for roles, keys and dates on the accounts screens (accounts spec 5.1). */

export const capital = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
const lower = (s: string) => s.charAt(0).toLowerCase() + s.slice(1);

const SHORT_DATE: Intl.DateTimeFormatOptions = { year: 'numeric', month: 'short', day: 'numeric' };

export const shortDate = (value: string | Date) =>
  new Date(value).toLocaleDateString(undefined, SHORT_DATE);

/** Isolates a stored name or value inside translated text, only in the language preview. */
export function useDisplay() {
  const { preview } = useUiLanguage();
  return (value: string) => (preview ? isolate(value) : value);
}

/** `shortDate`, in the interface language's words when the preview is on. */
export function useShortDate() {
  const { preview } = useUiLanguage();
  const format = useUiFormat();
  return (value: string | Date) =>
    preview ? format.date(new Date(value), SHORT_DATE) : shortDate(value);
}

const description = (role: WorkspaceRole | OrganizationRole, kind: 'workspace' | 'organization') =>
  kind === 'workspace'
    ? WORKSPACE_ROLE_DESCRIPTIONS[role as WorkspaceRole]
    : ORGANIZATION_ROLE_DESCRIPTIONS[role as OrganizationRole];

/** "Editor: can also add and change records, comment and review". */
export const roleWords = (
  role: WorkspaceRole | OrganizationRole,
  kind: 'workspace' | 'organization' = 'workspace',
) => `${capital(role)}: ${lower(description(role, kind))}`;

const roleLabels = {
  viewer: msg`Viewer`,
  editor: msg`Editor`,
  admin: msg`Admin`,
  owner: msg`Owner`,
  member: msg`Member`,
};
const workspaceRoleHints = {
  viewer: msg`Can see everything in this workspace`,
  editor: msg`Can also add and change records, comment and review`,
  admin: msg`Can also change the workspace's structure and manage people and agents`,
};
const organizationRoleHints = {
  owner: msg`Admin in every workspace, and manages the organization and its owners`,
  admin: msg`Admin in every workspace, creates workspaces and invites people`,
  member: msg`Only the workspaces they are added to, with the role set there`,
};
export const roleLabel = (i18n: I18n, role: WorkspaceRole | OrganizationRole) =>
  i18n._(roleLabels[role]);
export const workspaceRoleHint = (i18n: I18n, role: WorkspaceRole) =>
  i18n._(workspaceRoleHints[role]);
export const organizationRoleHint = (i18n: I18n, role: OrganizationRole) =>
  i18n._(organizationRoleHints[role]);
export const workspaceRoleOptions = (i18n: I18n) =>
  WORKSPACE_ROLES.map((role) => ({
    value: role,
    label: roleLabel(i18n, role),
    hint: workspaceRoleHint(i18n, role),
  }));
/** Organization roles to choose from; only owners make owners. */
export const organizationRoleOptions = (i18n: I18n, canMakeOwners: boolean) =>
  [...ORGANIZATION_ROLES]
    .reverse()
    .filter((role) => canMakeOwners || role !== 'owner')
    .map((role) => ({
      value: role,
      label: roleLabel(i18n, role),
      hint: organizationRoleHint(i18n, role),
    }));

const KEY_ACCESS_WORDS = {
  read: msg`Read only`,
  write: msg`Read and write`,
  schema: msg`Read, write and change structure`,
};
export const keyAccessOptions = (i18n: I18n) =>
  (Object.keys(KEY_ACCESS) as KeyAccess[]).map((value) => ({
    value,
    label: i18n._(KEY_ACCESS_WORDS[value]),
  }));
export const keyAccessWords = (i18n: I18n, scopes: readonly Scope[]) =>
  i18n._(KEY_ACCESS_WORDS[keyAccessOf(scopes)]);

/** What an app connected over sign-in may do, in plain words (accounts spec 5). */
export const APP_SCOPE_WORDS: Partial<Record<Scope, string>> = {
  read: 'See everything in the workspace',
  write: 'Add and change records, events and notes',
  'schema:write': "Add objects and fields to the workspace's structure",
};

/** "Google", "Microsoft" or "Google or Microsoft", for sentences on the sign-in page. */
export function providerNames(providers: readonly SignInProvider[], i18n?: I18n): string {
  if (i18n && providers.length !== 1) {
    const first = SIGN_IN_PROVIDER_NAMES[providers[0] ?? 'google'];
    const second = SIGN_IN_PROVIDER_NAMES[providers[1] ?? 'microsoft'];
    return i18n._(msg`${first} or ${second}`);
  }
  return providers.length
    ? providers.map((p) => SIGN_IN_PROVIDER_NAMES[p]).join(' or ')
    : 'Google or Microsoft';
}

/**
 * Plain words for the error Google's or Microsoft's sign-in sends back to the
 * page in `?error=` (accounts spec 4.4, 9.2).
 *
 * - `email_not_verified`, `email_not_found`: Retainer only uses an address
 *   the provider verified. A work Microsoft account's address counts only
 *   once its organization has proven to Microsoft that it owns the domain.
 * - `account_not_linked`: someone already signs in with this address another
 *   way, and this account did not verify the address, or is a second account
 *   from the same provider.
 * - `unable_to_create_user`, `unable_to_link_account`: two first sign-ins
 *   met (another tab, a double click). The other one finished, so signing in
 *   again works.
 */
export function signInError(code: string | null, i18n: I18n): string {
  if (!code) return '';
  const message = signInErrorMessage(code);
  return i18n._(message);
}

function signInErrorMessage(code: string) {
  switch (code.toLowerCase()) {
    case 'email_not_verified':
    case 'email_not_found':
      return msg`That account has no verified email address, so it cannot be used to sign in. With a work or school Microsoft account, your IT admin can verify your email domain with Microsoft; until then, sign in another way.`;
    case 'account_not_linked':
      return msg`Someone already signs in to Retainer with this email address another way, and this account cannot be added to theirs. Sign in the way you did before.`;
    case 'unable_to_create_user':
    case 'unable_to_link_account':
      return msg`Your account was just set up in another tab or window. Sign in again.`;
    default:
      return msg`Signing in did not work. Try again.`;
  }
}

/**
 * A query string without the `error` Google's sign-in adds when it fails,
 * so a failed sign-in can be retried and an OAuth request resumed with the
 * parameters it started with.
 */
export function withoutSignInError(search: string): string {
  const query = new URLSearchParams(search);
  query.delete('error');
  query.delete('error_description');
  const rest = query.toString();
  return rest ? `?${rest}` : '';
}

/** Whole role descriptions, with the same underlying role values. */
const workspaceRoleMessages = {
  viewer: msg`Viewer: can see everything in this workspace`,
  editor: msg`Editor: can also add and change records, comment and review`,
  admin: msg`Admin: can also change the workspace's structure and manage people and agents`,
};

export const localizedWorkspaceRole = (i18n: I18n, role: WorkspaceRole) =>
  i18n._(workspaceRoleMessages[role]);

const organizationRoleMessages = {
  owner: msg`Owner: admin in every workspace, and manages the organization and its owners`,
  admin: msg`Admin: admin in every workspace, creates workspaces and invites people`,
  member: msg`Member: only the workspaces they are added to, with the role set there`,
};

export const localizedOrganizationRole = (i18n: I18n, role: OrganizationRole) =>
  i18n._(organizationRoleMessages[role]);

const appScopeMessages = {
  read: msg`See everything in the workspace`,
  write: msg`Add and change records, events and notes`,
  'schema:write': msg`Add objects and fields to the workspace's structure`,
};

export function localizedAppScope(i18n: I18n, scope: Scope) {
  const message = appScopeMessages[scope as keyof typeof appScopeMessages];
  return message ? i18n._(message) : undefined;
}
