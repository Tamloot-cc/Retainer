import { AsyncLocalStorage } from 'node:async_hooks';
import { cimd } from '@better-auth/cimd';
import { fetchClientMetadataResource } from '@better-auth/cimd/node';
import { mcp } from '@better-auth/mcp';
import {
  oauthProviderAuthServerMetadata,
  verifyOAuthQueryParams,
} from '@better-auth/oauth-provider';
import { passkey } from '@better-auth/passkey';
import {
  LAST_SIGN_IN_COOKIE,
  pinnedWorkspaceOfResources,
  RECORDER_CLIENT_ID,
  type SignInProvider,
} from '@retainer/shared';
import { betterAuth } from 'better-auth';
import { drizzleAdapter } from 'better-auth/adapters/drizzle';
import { APIError } from 'better-auth/api';
import { lastLoginMethod } from 'better-auth/plugins';
import { jwt } from 'better-auth/plugins/jwt';
import type { GoogleOptions } from 'better-auth/social-providers';
import { drizzle } from 'drizzle-orm/postgres-js';
import { ACCOUNT_COOKIE_PREFIX } from '../auth/account-session.js';
import {
  AUTH_BASE_PATH,
  cliOAuthSettings,
  GENERATION_CLAIM,
  GRANT_CLAIM,
  INSTALLATION_CLAIM,
  installationOAuthSettings,
  oauthSettings,
  RECORDER_LINKEDIN_CLAIM,
  RECORDER_LOGIN_CLAIM,
  RECORDER_SCHEDULE_CLAIM,
  recorderOAuthSettings,
  WORKSPACE_CLAIM,
} from '../auth/oauth-token.js';
import { type AccountsConfig, signInProviders } from '../config.js';
import { CLI_CLIENT_ID, CLI_LOGIN_CLAIM } from '../db/cli.js';
import type { Sql } from '../db/client.js';
import { isUuid } from '../db/ids.js';
import { RECORDER_SCOPE, recorderAccess } from '../db/recorder.js';
import {
  authAccounts,
  authRateLimits,
  authVerifications,
  jwks,
  oauthAccessTokens,
  oauthClientAssertions,
  oauthClientResources,
  oauthClients,
  oauthConsents,
  oauthRefreshTokens,
  oauthResources,
  passkeys,
  sessions,
  users,
} from '../db/schema.js';
import type { Device } from './devices.js';
import { AGENT_OAUTH_SCOPES, APP_SIGN_IN_SCOPES, isAppSignInScopes } from './extensions.js';
import { storedToken } from './logins.js';
import { microsoftAccountKey, microsoftProvider } from './microsoft.js';
import { authorizePasskeyRegistration, proofSchema } from './passkey-changes.js';
import { linkPinnedResource, pinnedRequest } from './pinned.js';
import { type RecorderPermissions, recordRecorderLogin } from './recorder.js';

/**
 * Better Auth (accounts spec A2, 4.4, 4.11, 4.12). Only this module imports
 * it, and only the code that serves /account loads this module: the API
 * never does (`pnpm lint` checks it).
 *
 * People sign in with Google or Microsoft, or with a passkey they added after
 * a first sign-in with one of them. There are no passwords and no email
 * sign-in.
 *
 * A person is the provider account they first signed in with, matched by the
 * provider's own ID, never by email. A second provider joins the same person
 * only when it verified the person's email address (`accountLinking` below),
 * so an address a provider never verified can neither create a person nor
 * reach someone else's account or invitations.
 */

/**
 * The header the client's address arrives in, set by Retainer's own entry
 * code from the connection or API Gateway's source IP, never by the client
 * (routes.ts strips any it sends). Better Auth keys sign-in rate limits on it.
 */
export const CLIENT_IP_HEADER = 'x-retainer-client-ip';

export const SESSION_DAYS = 30;

/** Better Auth's models, mapped onto Retainer's tables (db/schema.ts). */
const MODELS = {
  users,
  sessions,
  auth_accounts: authAccounts,
  auth_verifications: authVerifications,
  passkeys,
  auth_rate_limits: authRateLimits,
  jwks,
  oauth_clients: oauthClients,
  oauth_resources: oauthResources,
  oauth_client_resources: oauthClientResources,
  oauth_refresh_tokens: oauthRefreshTokens,
  oauth_access_tokens: oauthAccessTokens,
  oauth_consents: oauthConsents,
  oauth_client_assertions: oauthClientAssertions,
};

/** Where the web app's OAuth pages are (accounts spec 4.7, 5). */
export const OAUTH_SIGN_IN_PAGE = '/app/oauth/sign-in';
export const OAUTH_CONSENT_PAGE = '/app/oauth/consent';

/**
 * The workspace the person picked on the consent page, for the one request
 * that records their consent (`Auth.consent`). Better Auth asks for the
 * consent's reference with only the person and their session, so the choice
 * travels with the request rather than being stored on the session, where
 * two consents in two tabs would race.
 */
const pickedWorkspace = new AsyncLocalStorage<string>();

/**
 * Matches no workspace. Outside a consent request, Better Auth looks up an
 * existing consent with this reference and finds none, so every
 * authorization goes through the consent page and its picker.
 */
const NO_WORKSPACE = '00000000-0000-0000-0000-000000000000';

/** Tests stand in for Google here; production uses Google's own checks. */
export type GoogleOverrides = Pick<GoogleOptions, 'verifyIdToken' | 'getUserInfo'>;

export type AuthOptions = {
  /** A connection as the control role. */
  sql: Sql;
  /** Separate raw connection for writes from a Better Auth hook. */
  controlSql?: Sql;
  config: AccountsConfig;
  /** Where people reach Retainer, e.g. https://retainer.example. */
  publicOrigin: string;
  google?: GoogleOverrides;
  /** Tests run a local fake of Microsoft's sign-in service here. */
  microsoftAuthority?: string;
  /** Off only in tests, which sign in many times from one address. */
  rateLimit?: boolean;
  /** The restricted control reader validates existing sessions only. */
  restricted?: boolean;
  /**
   * Fetches client metadata documents. Production resolves the host once,
   * refuses private addresses and pins the address (@better-auth/cimd/node);
   * tests, which have no internet, serve documents themselves.
   */
  fetchClientMetadata?: typeof fetchClientMetadataResource;
  /**
   * The claims an app sign-in's ID token adds (extensions spec 8), checked
   * again when it is issued: null refuses the token.
   */
  appSignInClaims?: (input: {
    userId: string;
    clientId: string;
    workspaceId: string;
  }) => Promise<Record<string, unknown> | null>;
};

/** A signed-in person, as Better Auth reads their session. */
export type AccountSession = {
  user: {
    id: string;
    name: string;
    email: string;
    image?: string | null | undefined;
    disabledAt?: Date | null | undefined;
  };
  session: { id: string; expiresAt: Date; createdAt: Date };
};

/** What the rest of `accounts` uses of Better Auth. */
export type Auth = {
  /** Better Auth's own routes, under /account/auth. */
  handler: (request: Request) => Promise<Response>;
  /** The session a request's cookie carries, or null. Writes nothing. */
  getSession: (headers: Headers) => Promise<AccountSession | null>;
  /**
   * Runs a request with one workspace as its consent reference, and returns
   * Better Auth's answer: where to send the browser next. Consenting records
   * the person's consent for that workspace; an app sign-in finds the consent
   * `recordAppSignIn` stored, so no consent page is shown. The caller has
   * checked that the person can reach the workspace.
   */
  forWorkspace: (request: Request, workspaceId: string) => Promise<Response>;
  recordRecorderConsent: (
    request: Request,
    workspaceId: string,
    permissions: RecorderPermissions,
    device: Device | null,
  ) => Promise<Response>;
  validOAuthQuery: (query: string) => Promise<boolean>;
  /** RFC 8414 metadata for the authorization server. */
  authServerMetadata: (request: Request) => Promise<Response>;
  /** The providers people can sign in with here, for the sign-in page. */
  providers: SignInProvider[];
};

export function createAuth(options: AuthOptions): Auth {
  const auth = betterAuthFor(options);
  const forWorkspace = (request: Request, workspaceId: string) =>
    pickedWorkspace.run(workspaceId, () => auth.handler(request));
  return {
    handler: (request) => handle(auth, request),
    getSession: async (headers) => {
      const found = await auth.api.getSession({ headers });
      return found ? { user: found.user, session: found.session } : null;
    },
    forWorkspace,
    // The account pool still holds the organization lock. Commit the reference
    // on the auth pool so Better Auth's consent can reference it.
    recordRecorderConsent: (request, workspaceId, permissions, device) =>
      recordRecorderLogin(options.sql, workspaceId, permissions, device, (id) =>
        forWorkspace(request, id),
      ),
    validOAuthQuery: (query) => verifyOAuthQueryParams(query, options.config.secret),
    authServerMetadata: oauthProviderAuthServerMetadata(auth),
    providers: signInProviders(options.config),
  };
}

/** Where a page signs in with Google, with an ID token or by starting the redirect. */
const SOCIAL_SIGN_IN = `${AUTH_BASE_PATH}/sign-in/social`;

/**
 * Better Auth's answers when creating a person, or linking a provider account
 * to one, fails. The hooks below refuse with codes of their own, so these
 * mean the database refused the new row.
 */
const LOST_RACE = new Set(['unable to create user', 'unable to link account']);

/**
 * Two first sign-ins for one Google or Microsoft account at the same moment
 * (a double click, two tabs) both find no person and both create one, or both
 * link the account to the person with its address. The database keeps one,
 * and Better Auth answers the other "unable to create user" or "unable to
 * link account" (accounts spec 9.2). A sign-in with an ID token runs again:
 * the next run finds what the other made and signs in as that person. A sign-in through the provider's redirect cannot, because its code
 * works only once; its tab returns to the sign-in page with the error, and
 * the page says the account is ready and to sign in again.
 */
async function handle(auth: ReturnType<typeof betterAuthFor>, request: Request) {
  const url = new URL(request.url);
  if (request.method !== 'POST' || url.pathname !== SOCIAL_SIGN_IN) return auth.handler(request);
  // Each lost race means another sign-in committed a step: making the person,
  // then linking their account. Two retries cover both.
  let attempt = request;
  for (let retries = MAX_RETRIES; ; retries--) {
    const again = retries > 0 ? attempt.clone() : null;
    const response = await auth.handler(attempt);
    if (!again || response.status !== 401) return response;
    const body = (await response
      .clone()
      .json()
      .catch(() => null)) as { message?: string } | null;
    if (!body?.message || !LOST_RACE.has(body.message)) return response;
    attempt = again;
  }
}

const MAX_RETRIES = 2;

function betterAuthFor(options: AuthOptions) {
  const { config, publicOrigin, sql } = options;
  const origin = new URL(publicOrigin);
  const oauth = oauthSettings(publicOrigin);
  const restResource = installationOAuthSettings(publicOrigin).resource;
  const cliResource = cliOAuthSettings(publicOrigin).resource;
  const recorderResource = recorderOAuthSettings(publicOrigin).resource;
  return betterAuth({
    appName: 'Retainer',
    baseURL: publicOrigin,
    basePath: AUTH_BASE_PATH,
    secret: config.secret,
    trustedOrigins: [origin.origin],
    // Better Auth's multi-step writes, such as a new person and their Google
    // link, commit together: a sign-in in between would otherwise find the
    // person without the link and be refused.
    database: drizzleAdapter(drizzle(sql), { provider: 'pg', schema: MODELS, transaction: true }),
    user: {
      modelName: 'users',
      additionalFields: {
        disabledAt: { type: 'date', required: false, input: false },
        uiLanguage: { type: 'string', required: false, input: false },
      },
    },
    session: {
      modelName: 'sessions',
      expiresIn: SESSION_DAYS * 24 * 60 * 60,
      updateAge: 24 * 60 * 60,
      // Reading a session writes nothing; the web app refreshes it with a
      // POST when it loads (4.4).
      deferSessionRefresh: true,
      // A cached cookie would keep a revoked session alive until it expires.
      cookieCache: { enabled: false },
    },
    account: {
      modelName: 'auth_accounts',
      accountLinking: {
        // A sign-in whose account no one has yet, with the address of an
        // existing person, joins that person only if the provider verified
        // the address (Microsoft: microsoft.ts) and the person's address is
        // verified too. No provider is trusted without that. Otherwise it is
        // refused as `account_not_linked`; a separate person cannot be made,
        // since that address must keep leading to the one it belongs to.
        enabled: true,
        trustedProviders: [],
        requireLocalEmailVerified: true,
        allowDifferentEmails: false,
        // The person keeps the name and address they started with.
        updateUserInfoOnLink: false,
      },
    },
    verification: { modelName: 'auth_verifications' },
    emailAndPassword: { enabled: false },
    socialProviders: {
      ...(config.google
        ? {
            google: {
              clientId: config.google.clientId,
              clientSecret: config.google.clientSecret,
              prompt: 'select_account',
              ...options.google,
            },
          }
        : {}),
      ...(config.microsoft
        ? { microsoft: microsoftProvider(config.microsoft, options.microsoftAuthority) }
        : {}),
    },
    rateLimit: {
      enabled: options.rateLimit ?? true,
      // Counted in Postgres, so every function instance shares the limit.
      storage: 'database',
      modelName: 'auth_rate_limits',
    },
    advanced: {
      cookiePrefix: ACCOUNT_COOKIE_PREFIX,
      database: { generateId: 'uuid' },
      // Strict on the session cookie alone: Google's callback is a redirect
      // from another site, so the OAuth state cookie stays Lax (4.6).
      cookies: { session_token: { attributes: { sameSite: 'strict' } } },
      ipAddress: { ipAddressHeaders: [CLIENT_IP_HEADER] },
    },
    databaseHooks: {
      user: {
        create: {
          // Invitations compare against the address, so it must be one the
          // provider verified. Addresses are kept lowercase.
          before: async (user) => {
            if (!user.emailVerified) {
              throw new APIError('UNAUTHORIZED', {
                code: 'email_not_verified',
                message: 'The account you signed in with has not verified this email address.',
              });
            }
            return { data: { ...user, email: user.email.toLowerCase() } };
          },
        },
      },
      account: {
        create: {
          // One Google and one Microsoft account per person, as the database
          // also requires: another account from the same provider with the
          // person's address is refused, not merged in. Read through the
          // adapter, which joins a transaction the account is created in.
          before: async (account, ctx) => {
            const existing = ctx
              ? await ctx.context.internalAdapter.findAccounts(account.userId)
              : await sql<{ providerId: string }[]>`
                  select provider_id as "providerId" from auth_accounts
                  where user_id = ${account.userId}`;
            if (existing.some((other) => other.providerId === account.providerId)) {
              throw new APIError('UNAUTHORIZED', {
                code: 'account_not_linked',
                message: 'This email address already belongs to a person who signs in another way.',
              });
            }
            return { data: account };
          },
        },
      },
      session: {
        create: {
          // Read through Better Auth's adapter, which joins the transaction a
          // session may be created in (a passkey registration's). A query on
          // the pool itself would wait for that transaction's connection.
          before: async (session, ctx) => {
            const disabled = ctx
              ? Boolean(
                  (
                    (await ctx.context.internalAdapter.findUserById(session.userId)) as {
                      disabledAt?: Date | null;
                    } | null
                  )?.disabledAt,
                )
              : (
                  await sql<{ disabled: boolean }[]>`
                    select disabled_at is not null as disabled from users where id = ${session.userId}`
                )[0]?.disabled;
            if (disabled) return false;
            return { data: session };
          },
        },
      },
    },
    // The OAuth plugin can seed resources at startup, including on a session read.
    plugins: [
      microsoftAccountKey(),
      passkey({
        // Passkeys belong to one domain forever (4.11): the public origin's.
        rpID: origin.hostname,
        rpName: 'Retainer',
        origin: origin.origin,
        authenticatorSelection: { userVerification: 'required', residentKey: 'preferred' },
        schema: { passkey: { modelName: 'passkeys' } },
        registration: {
          afterVerification: async ({ ctx, verification, user, clientData }) => {
            const proof = ctx.headers?.get('x-retainer-passkey-proof');
            if (!proof) return;
            const session = ctx.context.session?.session;
            const credential = verification.registrationInfo?.credential;
            try {
              if (!session || !credential) throw new Error('missing passkey registration context');
              await authorizePasskeyRegistration(
                options.controlSql ?? sql,
                { userId: user.id, sessionId: session.id },
                proofSchema.parse(JSON.parse(proof)),
                origin.origin,
                credential,
                clientData.response.attestationObject,
              );
            } catch {
              throw new APIError('FORBIDDEN', {
                code: 'PASSKEY_PROOF_REQUIRED',
                message: 'Verify the change with an enrolled passkey and try again.',
              });
            }
          },
        },
      }),
      // Signs MCP access tokens: EdDSA keys, stored with the private half
      // encrypted. The API verifies with the public half (4.7).
      jwt({
        jwks: { keyPairConfig: { alg: 'EdDSA', crv: 'Ed25519' } },
        // Sessions are cookies; no JWT goes out with them.
        disableSettingJwtHeader: true,
        schema: { jwks: { modelName: 'jwks' } },
      }),
      mcp({
        resource: oauth.resource,
        resources: [
          {
            identifier: restResource,
            name: 'Retainer workspace apps',
            allowedScopes: ['read', 'write', 'offline_access'],
          },
        ],
        // REST is explicit opt-in at registration; MCP keeps its existing default.
        // Connecting still requires the exact client ID in a reviewed manifest.
        clientRegistrationAllowedResources: [restResource],
        loginPage: OAUTH_SIGN_IN_PAGE,
        consentPage: OAUTH_CONSENT_PAGE,
        // What an agent's key can have, never admin; offline_access gets a
        // refresh token. The person's role caps them on every request. The
        // identity scopes serve app sign-in alone (extensions spec 8). Every
        // registered client may ask for them, so the authorization route
        // refuses any request for them that is not an app sign-in, and leaves
        // them out when a request names no scope.
        scopes: [...AGENT_OAUTH_SCOPES, ...APP_SIGN_IN_SCOPES, RECORDER_SCOPE],
        clientRegistrationDefaultScopes: AGENT_OAUTH_SCOPES,
        clientRegistrationAllowedScopes: [...APP_SIGN_IN_SCOPES],
        grantTypes: ['authorization_code', 'refresh_token'],
        accessTokenExpiresIn: 60 * 60,
        // Better Auth's own format, stated because logins.ts looks tokens up by it.
        storeTokens: { hash: async (token) => storedToken(token) },
        // Clients without a metadata document register themselves, rate
        // limited; native clients may use loopback redirects.
        allowDynamicClientRegistration: true,
        allowUnauthenticatedClientRegistration: true,
        clientRegistrationDefaultApplicationType: 'infer',
        postLogin: {
          // Never redirects: the workspace is picked on the consent page.
          page: OAUTH_CONSENT_PAGE,
          shouldRedirect: () => false,
          consentReferenceId: () => pickedWorkspace.getStore() ?? NO_WORKSPACE,
        },
        // Who the person is, in an app sign-in's ID token; the claims below
        // add where (extensions spec 8). Better Auth reserves these standard
        // names for this hook.
        customIdTokenClaims: ({ user, scopes }) =>
          isAppSignInScopes(scopes)
            ? { name: user.name, email: user.email, email_verified: user.emailVerified }
            : {},
        extensions: [
          {
            claims: {
              accessToken: ({ resources, client }) => {
                if (resources?.includes(cliResource) && client.clientId !== CLI_CLIENT_ID) {
                  throw new APIError('BAD_REQUEST', {
                    code: 'invalid_grant',
                    message: 'The CLI resource requires the first-party client.',
                  });
                }
                if (
                  (client.clientId === RECORDER_CLIENT_ID ||
                    resources?.includes(recorderResource)) &&
                  (client.clientId !== RECORDER_CLIENT_ID ||
                    resources?.length !== 1 ||
                    resources[0] !== recorderResource)
                )
                  throw new APIError('BAD_REQUEST', {
                    code: 'invalid_target',
                    message: 'The first-party recorder must use its own resource.',
                  });
                return {};
              },
              // An app sign-in's ID token: who the person is in the workspace
              // and which installation they opened. Nothing else gets one.
              idToken: async ({ referenceId, client, user, scopes }) => {
                const claims =
                  user && referenceId && isUuid(referenceId) && isAppSignInScopes(scopes)
                    ? await options.appSignInClaims?.({
                        userId: user.id,
                        clientId: client.clientId,
                        workspaceId: referenceId,
                      })
                    : null;
                if (!claims)
                  throw new APIError('BAD_REQUEST', {
                    code: 'invalid_grant',
                    message: 'This app sign-in is no longer allowed; open the app from Retainer.',
                  });
                return claims;
              },
            },
          },
        ],
        customAccessTokenClaims: async ({ referenceId, resources, user }) => {
          if (!referenceId || !isUuid(referenceId) || referenceId === NO_WORKSPACE)
            throw new Error('refusing to issue an access token without an approved reference');
          if (resources?.includes(recorderResource)) {
            const [row] = await sql<
              { workspace_id: string; recorder_schedule: boolean; recorder_linkedin: boolean }[]
            >`
              select workspace_id,recorder_schedule,recorder_linkedin from oauth_grant_references
              where id=${referenceId} and kind='recorder'`;
            if (
              !user ||
              !row ||
              !(await recorderAccess(
                sql,
                { loginId: referenceId, userId: user.id },
                row.workspace_id,
              ))
            )
              throw new APIError('BAD_REQUEST', {
                code: 'invalid_grant',
                message: 'This recorder login has ended; sign in again.',
              });
            return {
              [WORKSPACE_CLAIM]: row.workspace_id,
              [RECORDER_LOGIN_CLAIM]: referenceId,
              ...(row.recorder_schedule && { [RECORDER_SCHEDULE_CLAIM]: true }),
              ...(row.recorder_linkedin && { [RECORDER_LINKEDIN_CLAIM]: true }),
            };
          }
          const [reference] = await sql<
            {
              kind: 'person' | 'installation' | 'cli';
              subject_id: string | null;
              workspace_id: string;
              credential_id: string | null;
              installation_id: string | null;
              generation: number | null;
              active: boolean;
            }[]
          >`select kind,workspace_id,credential_id,installation_id,generation,subject_id,active from retainer_oauth_reference(${referenceId}::uuid)`;
          if (!reference?.active)
            throw new APIError('BAD_REQUEST', {
              code: 'invalid_grant',
              message: 'This grant is inactive; connect again.',
            });
          if (resources?.includes(cliResource)) {
            if (
              resources.length !== 1 ||
              reference.kind !== 'cli' ||
              reference.subject_id !== user?.id
            ) {
              throw new APIError('BAD_REQUEST', {
                code: 'invalid_grant',
                message: 'The CLI resource requires a CLI login.',
              });
            }
            return { [CLI_LOGIN_CLAIM]: referenceId };
          }
          if (resources?.includes(restResource)) {
            if (
              resources.length !== 1 ||
              reference.kind !== 'installation' ||
              !reference.credential_id ||
              !reference.installation_id ||
              !reference.generation
            )
              throw new Error('REST requires a separate installation consent');
            return {
              [WORKSPACE_CLAIM]: reference.workspace_id,
              [INSTALLATION_CLAIM]: reference.installation_id,
              [GRANT_CLAIM]: reference.credential_id,
              [GENERATION_CLAIM]: reference.generation,
            };
          }
          if (reference.kind !== 'person' || reference.workspace_id !== referenceId)
            throw new Error('MCP requires a separate person consent');
          // An address pinned to one workspace (4.7) is a resource of its
          // own; its token is for that workspace and that resource alone.
          const pinned = pinnedWorkspaceOfResources(resources ?? [], publicOrigin);
          if (pinned && (resources?.length !== 1 || pinned !== reference.workspace_id))
            throw new APIError('BAD_REQUEST', {
              code: 'invalid_target',
              message: "This connection's address is for a different workspace.",
            });
          return { [WORKSPACE_CLAIM]: reference.workspace_id };
        },
        schema: {
          oauthClient: { modelName: 'oauth_clients' },
          oauthResource: { modelName: 'oauth_resources' },
          oauthClientResource: { modelName: 'oauth_client_resources' },
          oauthRefreshToken: { modelName: 'oauth_refresh_tokens' },
          oauthAccessToken: { modelName: 'oauth_access_tokens' },
          oauthConsent: { modelName: 'oauth_consents' },
          oauthClientAssertion: { modelName: 'oauth_client_assertions' },
        },
      }),
      // Remembers in a cookie how this browser last signed in, so the
      // sign-in page can mark that button. Nothing goes in the database.
      lastLoginMethod({
        cookieName: LAST_SIGN_IN_COOKIE,
        maxAge: 365 * 24 * 60 * 60,
        // Redirects and passkeys are recognised already; a sign-in with an
        // ID token is not.
        customResolveMethod: (ctx) =>
          ctx.path === '/sign-in/social' && ctx.body?.idToken ? ctx.body.provider : null,
      }),
      // Claude identifies itself with a client metadata document, fetched
      // from the internet: only the control function has a route out (4.6).
      cimd({
        fetchClientMetadataResource: options.fetchClientMetadata ?? fetchClientMetadataResource,
        // A client registering from its metadata document during an
        // authorization that names an address pinned to one workspace (4.7)
        // is linked to it here, before Better Auth checks the resource. The
        // authorize route links the clients it already knows.
        onClientCreated: async ({ client, context }) => {
          const resource = (context.query as { resource?: string | string[] } | undefined)
            ?.resource;
          const pinned = pinnedRequest(
            resource === undefined ? [] : [resource].flat(),
            client.clientId,
            publicOrigin,
          );
          if (pinned) await linkPinnedResource(sql, pinned);
        },
      }),
    ].filter(() => !options.restricted),
  });
}
