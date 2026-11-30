import { describe, expect, it } from 'vitest';
import { gmailScopes, nangoGmailIntegrationId, verifyNangoGmailGrant } from './nango-gmail.js';

describe('nangoGmailIntegrationId', () => {
  it('defaults to google-mail', () => {
    expect(nangoGmailIntegrationId({})).toBe('google-mail');
    expect(nangoGmailIntegrationId({ RETAINER_GMAIL_NANGO_INTEGRATION_ID: '' })).toBe(
      'google-mail',
    );
  });

  it('uses the configured integration', () => {
    expect(nangoGmailIntegrationId({ RETAINER_GMAIL_NANGO_INTEGRATION_ID: 'retainer-gmail' })).toBe(
      'retainer-gmail',
    );
  });

  it('rejects a malformed ID', () => {
    expect(nangoGmailIntegrationId({ RETAINER_GMAIL_NANGO_INTEGRATION_ID: 'a/b' })).toBeNull();
  });
});

describe('verifyNangoGmailGrant', () => {
  const readonly = 'https://www.googleapis.com/auth/gmail.readonly';
  const compose = 'https://www.googleapis.com/auth/gmail.compose';
  const check = (scope: string, allowSending: boolean) =>
    verifyNangoGmailGrant(
      { apiKey: 'key', integrationId: 'google-mail', connectionId: 'c1', compose: allowSending },
      AbortSignal.timeout(5000),
      (async () =>
        Response.json({
          connection_id: 'c1',
          provider_config_key: 'google-mail',
          provider: 'google-mail',
          credentials: { type: 'OAUTH2', raw: { scope } },
        })) as unknown as typeof fetch,
    );

  it('needs read-only Gmail, plus compose exactly when the member allowed sending', async () => {
    await expect(check(readonly, false)).resolves.toBeUndefined();
    await expect(check(`${readonly} ${compose} openid`, true)).resolves.toBeUndefined();
    await expect(check(readonly, true)).rejects.toMatchObject({ code: 'provider_scope_missing' });
    await expect(check(`${readonly} ${compose}`, false)).rejects.toMatchObject({
      code: 'provider_scope_excessive',
    });
    await expect(check(compose, true)).rejects.toMatchObject({ code: 'provider_scope_missing' });
  });

  it('requests compose only when the member allowed sending', () => {
    expect(gmailScopes(false)).toBe(readonly);
    expect(gmailScopes(true)).toBe(`${readonly},${compose}`);
  });
});
