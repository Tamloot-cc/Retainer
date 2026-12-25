import { describe, expect, it } from 'vitest';
import { createUiI18n } from '../locales/i18n.js';
import {
  localizedAppScope,
  localizedOrganizationRole,
  localizedWorkspaceRole,
  providerNames,
  signInError,
  withoutSignInError,
} from './format.js';

describe('signInError', () => {
  const i18n = createUiI18n();
  it('says nothing without an error', () => {
    expect(signInError(null, i18n)).toBe('');
  });

  it('tells someone who lost a simultaneous first sign-in to sign in again', () => {
    for (const code of ['unable_to_create_user', 'unable_to_link_account']) {
      expect(signInError(code, i18n)).toMatch(
        /just set up in another tab or window. Sign in again/,
      );
      expect(signInError(code, i18n)).not.toMatch(/verified/);
    }
  });

  it('names an address the provider has not verified, whatever the code’s case', () => {
    for (const code of ['email_not_verified', 'EMAIL_NOT_VERIFIED', 'email_not_found']) {
      expect(signInError(code, i18n)).toMatch(/no verified email address/);
      expect(signInError(code, i18n)).toMatch(
        /IT admin to verify your email domain with Microsoft/,
      );
    }
  });

  it('sends someone whose address is already in use back the way they came', () => {
    expect(signInError('account_not_linked', i18n)).toMatch(
      /already signs in another way\. Use that instead/,
    );
  });

  it('falls back to a plain retry', () => {
    expect(signInError('state_not_found', i18n)).toBe('Couldn’t sign in. Try again.');
  });
});

describe('providerNames', () => {
  it('names the providers that are on', () => {
    expect(providerNames(['google'])).toBe('Google');
    expect(providerNames(['microsoft'])).toBe('Microsoft');
    expect(providerNames(['google', 'microsoft'])).toBe('Google or Microsoft');
  });
});

describe('withoutSignInError', () => {
  it("drops the provider's error and keeps an OAuth request's parameters", () => {
    expect(withoutSignInError('?client_id=c&sig=s&error=access_denied&error_description=no')).toBe(
      '?client_id=c&sig=s',
    );
    expect(withoutSignInError('?error=access_denied')).toBe('');
  });
});

describe('account role and scope descriptions', () => {
  it('resolves descriptors when the same locale instance changes language', () => {
    const i18n = createUiI18n('en');
    expect(localizedWorkspaceRole(i18n, 'viewer')).toBe(
      'Viewer: can see everything in this workspace',
    );
    expect(localizedOrganizationRole(i18n, 'owner')).toBe(
      'Owner: admin in every workspace, and manages the organization and its owners',
    );
    expect(localizedAppScope(i18n, 'write')).toBe('Add and change records, events and notes');
    i18n.activate('he');
    expect(localizedWorkspaceRole(i18n, 'viewer')).toMatch(/צופה/);
    expect(localizedOrganizationRole(i18n, 'owner')).toMatch(/בעלות על הארגון/);
    expect(localizedAppScope(i18n, 'write')).toBe('הוספה ושינוי של רשומות, אירועים והערות');
    expect(localizedAppScope(i18n, 'admin')).toBeUndefined();
  });
});
