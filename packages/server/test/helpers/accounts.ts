import { randomUUID } from 'node:crypto';
import { LAST_SIGN_IN_COOKIE } from '@retainer/shared';
import type { Hono } from 'hono';
import { createAccountsServer } from '../../src/accounts/index.js';
import { type AppDeps, createApp } from '../../src/api/app.js';
import { CONTROL_ROLE, loadConfig } from '../../src/config.js';
import { RUNTIME_ROLE } from '../../src/db/client.js';
import type { ExtensionCatalog } from '../../src/extensions/catalog.js';
import type { FileStorage } from '../../src/file-storage/contract.js';
import type { TestDatabase } from './db.js';
import { type FakeMicrosoft, MICROSOFT_SETTINGS, type MicrosoftAccount } from './microsoft.js';

/**
 * Accounts mode in-process (accounts spec 8): the API and /account, with a
 * fake Google and, when a test asks, a fake Microsoft. Tests sign in through
 * Better Auth's real endpoints. The Google fake trusts the ID token, which is
 * the profile as JSON; the Microsoft one is a local server that signs real
 * tokens (microsoft.ts), so Retainer's own Microsoft rule runs unchanged.
 */

export const ORIGIN = 'http://localhost:8787';
export const AUTH_SECRET = 'test-auth-secret-0123456789abcdef0123456789';

export type GoogleProfile = {
  sub: string;
  email: string;
  name: string;
  email_verified?: boolean;
};

export type AccountsTestApp = {
  /** /account, as the control function serves it. */
  accounts: Hono;
  /** /v1 and the rest, as the api function serves it. */
  api: ReturnType<typeof createApp>;
  /** Signs in with a Google ID token; the response, as Better Auth gives it. */
  googleIdToken: (profile?: Partial<GoogleProfile>) => Promise<Response>;
  /** Signs in with Google; returns the Cookie header to send. */
  signIn: (profile?: Partial<GoogleProfile>) => Promise<{ cookie: string; userId: string }>;
  /** Signs in with a Microsoft ID token, or a raw token; the response, as Better Auth gives it. */
  microsoftIdToken: (account: MicrosoftAccount | string) => Promise<Response>;
  /** Signs in with a Microsoft ID token; returns the Cookie header to send. */
  signInWithMicrosoft: (account: MicrosoftAccount) => Promise<{ cookie: string; userId: string }>;
  /**
   * Signs in through Microsoft's redirect, as the web app does: starts it,
   * then lands on the callback with a code for the account. Returns where the
   * browser is sent, the error it carries, and the session cookie if one was set.
   */
  microsoftRedirect: (account: MicrosoftAccount) => Promise<{
    path: string;
    error: string | null;
    cookie: string | null;
    /** How the browser is remembered to have signed in, if the callback set it. */
    lastSignIn: string | null;
  }>;
  /** A request to /account with the web app's headers. */
  account: (
    path: string,
    init?: { method?: string; cookie?: string; body?: unknown },
  ) => Promise<Response>;
  /** A request to /v1 with a session cookie, in one workspace. */
  v1: (
    path: string,
    init: {
      cookie: string;
      workspace?: string;
      staffGrant?: string;
      idempotencyKey?: string;
      method?: string;
      body?: unknown;
    },
  ) => Promise<Response>;
};

export function startAccountsApp(
  db: TestDatabase,
  options: {
    /** Serves client metadata documents, which come from the internet in production. */
    fetchClientMetadata?: (input: string | URL | Request) => Promise<Response>;
    /** Turns Microsoft sign-in on, against this fake. */
    microsoft?: FakeMicrosoft;
    /** False runs with Microsoft alone. */
    google?: boolean;
    mail?: boolean;
    hostedOnboarding?: boolean;
    controlPoolMax?: number;
    platformAdmin?: boolean;
    extensionCatalog?: ExtensionCatalog;
    fileStorage?: FileStorage;
    recordings?: AppDeps['recordings'];
    /** Turns the workspace agent's routes on (agent spec §6.1). */
    agent?: AppDeps['agent'];
    agentWhatsApp?: AppDeps['agentWhatsApp'];
    jobs?: AppDeps['jobs'];
    /** Agents of the rebuild, as RETAINER_AGENTS turns them on. */
    agents?: AppDeps['agents'];
    voiceAgents?: AppDeps['voiceAgents'];
    runTokens?: AppDeps['runTokens'];
    extensionActivation?: AppDeps['extensionActivation'];
    extensionSecrets?: AppDeps['extensionSecrets'];
    webhooks?: AppDeps['webhooks'];
    /** The domain of workspace email addresses, for a run on a real one. */
    inboxDomain?: string;
    /** Sets the Pages address, which turns publishing and links on. */
    pagesOrigin?: string;
  } = {},
): AccountsTestApp {
  const config = loadConfig({
    DATABASE_URL: db.url,
    RETAINER_AUTH_SECRET: AUTH_SECRET,
    ...(options.google === false
      ? {}
      : { RETAINER_GOOGLE_CLIENT_ID: 'test-client', RETAINER_GOOGLE_CLIENT_SECRET: 'test-secret' }),
    ...(options.microsoft ? MICROSOFT_SETTINGS : {}),
    ...(options.mail
      ? {
          RETAINER_SMTP_URL: 'smtp://mail.invalid',
          RETAINER_MAIL_FROM: 'Retainer <test@example.test>',
        }
      : {}),
    RETAINER_PUBLIC_ORIGIN: ORIGIN,
    LOG_LEVEL: 'error',
    ...(options.extensionCatalog
      ? {
          RETAINER_EXTENSION_CATALOG: JSON.stringify(
            options.extensionCatalog.list().map(({ manifest, actorCeiling, runtimeEnabled }) => ({
              manifest,
              actorCeiling,
              runtimeEnabled,
            })),
          ),
        }
      : {}),
  });
  const accounts = createAccountsServer({
    config,
    ...(options.hostedOnboarding ? { hostedOnboarding: true } : {}),
    ...(options.platformAdmin ? { platformAdmin: true } : {}),
    sql: db.connect({ role: CONTROL_ROLE, max: options.controlPoolMax ?? 4 }),
    authSql: db.connect({ role: CONTROL_ROLE, max: options.controlPoolMax ?? 4 }),
    clientIp: () => '192.0.2.1',
    rateLimit: false,
    ...(options.fetchClientMetadata
      ? { fetchClientMetadata: options.fetchClientMetadata as never }
      : {}),
    ...(options.microsoft ? { microsoftAuthority: options.microsoft.authority } : {}),
    google: {
      verifyIdToken: async () => true,
      getUserInfo: async (token) => {
        const profile = JSON.parse(token.idToken ?? '{}') as GoogleProfile;
        // Better Auth's own type for this is narrower than what it accepts.
        return {
          user: {
            id: profile.sub,
            email: profile.email,
            name: profile.name,
            emailVerified: profile.email_verified ?? true,
          },
          data: profile,
        } as never;
      },
    },
  }) as unknown as Hono;
  const api = createApp({
    sql: db.connect({ role: RUNTIME_ROLE, max: 4 }),
    publicOrigin: ORIGIN,
    accountsSecret: AUTH_SECRET,
    inboxDomain: options.inboxDomain ?? 'inbox.example.com',
    ...(options.platformAdmin ? { platformAdmin: true } : {}),
    ...(options.extensionCatalog ? { extensionCatalog: options.extensionCatalog } : {}),
    ...(options.fileStorage ? { fileStorage: options.fileStorage } : {}),
    ...(options.recordings ? { recordings: options.recordings } : {}),
    ...(options.agent ? { agent: options.agent } : {}),
    agentWhatsApp: options.agentWhatsApp,
    ...(options.jobs ? { jobs: options.jobs } : {}),
    ...(options.agents ? { agents: options.agents } : {}),
    ...(options.voiceAgents ? { voiceAgents: options.voiceAgents } : {}),
    ...(options.extensionActivation ? { extensionActivation: options.extensionActivation } : {}),
    ...(options.extensionSecrets ? { extensionSecrets: options.extensionSecrets } : {}),
    ...(options.webhooks ? { webhooks: options.webhooks } : {}),
    ...(options.runTokens ? { runTokens: options.runTokens } : {}),
    ...(options.pagesOrigin ? { pagesOrigin: options.pagesOrigin } : {}),
  });

  /** Better Auth's sign-in, as a page starts it. */
  const socialSignIn = (body: unknown) =>
    accounts.request(`${ORIGIN}/account/auth/sign-in/social`, {
      method: 'POST',
      headers: { origin: ORIGIN, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });

  /** The person a successful sign-in made, and the Cookie header to send as them. */
  const signedIn = async (res: Response) => {
    if (!res.ok) throw new Error(`sign-in failed: ${res.status} ${await res.text()}`);
    const cookie = sessionCookie(res);
    if (!cookie) throw new Error('sign-in set no session cookie');
    const body = (await res.json()) as { user: { id: string } };
    return { cookie, userId: body.user.id };
  };

  const googleIdToken = async (input: Partial<GoogleProfile> = {}) => {
    const profile: GoogleProfile = {
      sub: input.sub ?? randomUUID(),
      email: input.email ?? `${randomUUID().slice(0, 8)}@example.test`,
      name: input.name ?? 'Test Person',
      email_verified: input.email_verified ?? true,
    };
    return socialSignIn({ provider: 'google', idToken: { token: JSON.stringify(profile) } });
  };

  const microsoftIdToken = async (account: MicrosoftAccount | string) => {
    if (!options.microsoft) throw new Error('start the app with a fake Microsoft');
    const token = typeof account === 'string' ? account : await options.microsoft.idToken(account);
    return socialSignIn({ provider: 'microsoft', idToken: { token } });
  };

  const json = (body: unknown) =>
    body === undefined
      ? {}
      : { body: JSON.stringify(body), headers: { 'content-type': 'application/json' } };

  return {
    accounts,
    api,
    googleIdToken,
    signIn: async (input = {}) => signedIn(await googleIdToken(input)),
    microsoftIdToken,
    signInWithMicrosoft: async (account) => signedIn(await microsoftIdToken(account)),
    microsoftRedirect: async (account) => {
      const microsoft = options.microsoft;
      if (!microsoft) throw new Error('start the app with a fake Microsoft');
      const started = await socialSignIn({
        provider: 'microsoft',
        callbackURL: '/app/',
        errorCallbackURL: '/app/',
      });
      if (!started.ok) throw new Error(`could not start: ${started.status}`);
      const { url } = (await started.json()) as { url: string };
      const authorize = new URL(url);
      if (!authorize.href.startsWith(`${microsoft.authority}/common/oauth2/v2.0/authorize`)) {
        throw new Error(`sent to ${authorize.origin}${authorize.pathname}`);
      }
      const state = authorize.searchParams.get('state') ?? '';
      const landed = await accounts.request(
        `${ORIGIN}/account/auth/callback/microsoft?code=${microsoft.codeFor(account)}&state=${state}`,
        {
          headers: {
            cookie: started.headers
              .getSetCookie()
              .map((c) => c.split(';')[0])
              .join('; '),
          },
        },
      );
      if (landed.status !== 302) throw new Error(`callback answered ${landed.status}`);
      const place = new URL(landed.headers.get('location') ?? '', ORIGIN);
      return {
        path: place.pathname,
        error: place.searchParams.get('error'),
        cookie: sessionCookie(landed),
        lastSignIn: lastSignInCookie(landed)?.value ?? null,
      };
    },
    account: async (path, init = {}) => {
      const body = json(init.body);
      return accounts.request(`${ORIGIN}${path}`, {
        method: init.method ?? 'GET',
        ...body,
        headers: {
          origin: ORIGIN,
          'x-retainer-client': 'web',
          ...(init.cookie ? { cookie: init.cookie } : {}),
          ...('headers' in body ? body.headers : {}),
        },
      });
    },
    v1: async (path, init) => {
      const body = json(init.body);
      return api.request(`${ORIGIN}${path}`, {
        method: init.method ?? 'GET',
        ...body,
        headers: {
          origin: ORIGIN,
          'x-retainer-client': 'web',
          cookie: init.cookie,
          ...(init.workspace ? { 'x-retainer-workspace': init.workspace } : {}),
          ...(init.staffGrant ? { 'x-retainer-platform-admin': init.staffGrant } : {}),
          ...(init.idempotencyKey ? { 'idempotency-key': init.idempotencyKey } : {}),
          ...('headers' in body ? body.headers : {}),
        },
      });
    },
  };
}

/** The session cookie a response set, as a Cookie header, or null. */
export function sessionCookie(res: Response): string | null {
  const set = res.headers.getSetCookie().find((c) => c.includes('.session_token='));
  return set?.split(';')[0] ?? null;
}

/** The last-sign-in cookie a response set: its value and the whole Set-Cookie line. */
export function lastSignInCookie(res: Response): { value: string; header: string } | null {
  const header = res.headers.getSetCookie().find((c) => c.startsWith(`${LAST_SIGN_IN_COOKIE}=`));
  return header
    ? { value: header.slice(LAST_SIGN_IN_COOKIE.length + 1).split(';')[0] ?? '', header }
    : null;
}
