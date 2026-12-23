import {
  effectiveWorkspaceRole,
  type OrganizationRole,
  pinnedWorkspaceOfResources,
  RECORDER_CLIENT_ID,
  type WorkspaceRole,
} from '@retainer/shared';
import { type Context, Hono } from 'hono';
import { createMiddleware } from 'hono/factory';
import { z } from 'zod';
import { WORKSPACE_HEADER } from '../auth/account-session.js';
import { allowsCliAccountRoute } from '../auth/cli-routes.js';
import { bearerToken } from '../auth/middleware.js';
import {
  cliOAuthSettings,
  tokenNamesAudience,
  verifyAccountCliToken,
} from '../auth/oauth-token.js';
import { requireWebHeader } from '../auth/session.js';
import { CLI_CLIENT_ID } from '../db/cli.js';
import type { Sql } from '../db/client.js';
import { isUuid } from '../db/ids.js';
import { staffAccessLost } from '../db/platform-admin.js';
import { setScope, type Tx } from '../db/tx.js';
import { getWorkspace } from '../db/workspaces.js';
import { AppError, forbidden, notFound } from '../errors.js';
import { ExtensionCatalog } from '../extensions/catalog.js';
import { maintenanceResponse, readOnlyViolation } from '../http/maintenance.js';
import { idParam, readBody, zodError } from '../http/request.js';
import { errorResponse, toAppError } from '../http/response.js';
import { listTemplates } from '../templates/catalog.js';
import { lockOrganization, lockWorkspaceOrganization } from '../workspaces/organizations.js';
import { type AccountSession, type Auth, CLIENT_IP_HEADER } from './auth.js';
import {
  approvalForBrowser,
  approvalStatus,
  createApproval,
  decideApproval,
  endElevation,
  openElevations,
  startElevation,
} from './cli-approvals.js';
import {
  cliConsent,
  ensureCliClient,
  lockCliLogin,
  recordCliLogin,
  revokeCliLogin,
} from './cli-logins.js';
import {
  queueCliRequest,
  remoteScreen,
  requireMail,
  screenExpiry,
  screenPath,
} from './cli-mail.js';
import * as connections from './connections.js';
import {
  AGENT_OAUTH_SCOPES,
  appSignInRequest,
  appSignInTarget,
  consentInstallation,
  IDENTITY_SCOPES,
  installationOptions,
  installationRequest,
  recordAppSignIn,
} from './extensions.js';
import { endReusedRefreshToken, replaceDeviceLogins } from './logins.js';
import {
  assertionSchema,
  passkeyChange,
  passkeyChangeOptions,
  proofSchema,
  removePasskey,
} from './passkey-changes.js';
import type { Person } from './people.js';
import * as people from './people.js';
import { linkPinnedResource, pinnedRequest } from './pinned.js';
import {
  currentStaffGrant,
  platformDirectoryQuery,
  platformWorkspaceTarget,
  resolveStaffWorkspace,
  staffDirectory,
} from './platform-admin.js';
import { ensureRecorderClient, recorderConsent } from './recorder.js';
import {
  mailTrusted,
  requirePresence,
  setConnectionTrust,
  setWhatsAppTrust,
  trustChange,
  trustOptions,
  trustTarget,
} from './trust.js';

/**
 * /account (accounts spec 4.5): Better Auth's routes, and the routes people
 * use to manage their account, organizations, workspaces, members and keys.
 * They take a session cookie only and are never reachable with an API key,
 * so an agent's key can never create a key, add a member or create a
 * workspace (ARCHITECTURE.md 7.1).
 */

export type { Person };

const named = z.object({ name: z.string().max(200) });
const role = z.object({ role: z.string() });
const uiLanguageSchema = z.enum(['en', 'he']);
type UiLanguage = z.infer<typeof uiLanguageSchema>;
export type AccountsEnv = {
  Bindings: Record<string, unknown>;
  Variables: { person: Person; session?: AccountSession };
};

export type AccountsDeps = {
  mailEnabled?: boolean;
  auth: Auth;
  platformAdmin?: boolean;
  hostedOnboarding?: boolean;
  restricted?: boolean;
  extensionCatalog?: ExtensionCatalog;
  /** A connection as the control role. */
  sql: Sql;
  publicOrigin: string;
  /** The client's address, from the connection, API Gateway or CloudFront, never a header the client set. */
  clientIp: (c: Context) => string | undefined;
};

/** Runs `read` as the app role in the workspace's row-level scope, then returns to the control role. */
async function inWorkspaceApp<T>(tx: Tx, workspaceId: string, read: () => Promise<T>) {
  await tx`set local role retainer_app`;
  await setScope(tx, workspaceId);
  const result = await read();
  await tx`set local role retainer_control`;
  return result;
}

/** The name the approval page shows for a CLI action's target, or undefined when the caller cannot act on it. */
async function actionTargetName(
  tx: Tx,
  catalog: ExtensionCatalog,
  operation: 'archive job plan' | 'enable extension' | 'remove extension',
  id: string,
  personId: string,
  admin: boolean,
): Promise<string | undefined> {
  switch (operation) {
    case 'archive job plan': {
      const [plan] = await tx<
        { name: string }[]
      >`select coalesce((select v.name from job_plan_versions v where v.plan_id=p.id order by number desc limit 1),'Job plan') as name
        from job_plans p where id=${id} and (kind='one_off' and owner_user_id=${personId} or ${admin})`;
      return plan?.name;
    }
    case 'enable extension':
    case 'remove extension': {
      const [installation] = await tx<
        { registration_id: string; version: string }[]
      >`select registration_id,version from extension_installations where id=${id}`;
      if (!installation) return undefined;
      return (
        catalog.find(installation.registration_id, installation.version)?.manifest.name ??
        installation.registration_id
      );
    }
  }
}

export function createAccountsApp(deps: AccountsDeps) {
  const app = new Hono<AccountsEnv>();
  const { sql } = deps;
  const cliResource = cliOAuthSettings(deps.publicOrigin).resource;
  const catalog = deps.extensionCatalog ?? new ExtensionCatalog();
  app.onError((error, c) =>
    deps.restricted && readOnlyViolation(error)
      ? maintenanceResponse(false, 'reads')
      : errorResponse(c, toAppError(error)),
  );
  if (deps.restricted)
    app.use('*', async (c, next) => {
      const { method, path } = c.req;
      const read = method === 'GET' || method === 'HEAD';
      if (read && ['/account', '/account/'].includes(path)) return next();
      if (method === 'POST' && path === '/account/auth/get-session')
        return maintenanceResponse(true, 'session-refresh');
      return maintenanceResponse(true, read ? 'reads' : 'writes');
    });
  app.notFound((c) =>
    errorResponse(c, new AppError(404, 'not_found', `no route for ${c.req.method} ${c.req.path}`)),
  );

  app.use('*', async (c, next) => {
    const bearer = bearerToken(c.req.header('authorization'));
    if (
      bearer &&
      tokenNamesAudience(bearer, cliResource) &&
      !allowsCliAccountRoute(c.req.method, c.req.path)
    )
      throw forbidden('The Retainer CLI cannot call this route.');
    await next();
  });

  // Better Auth trusts only this header for the client's address, so a
  // value the client sent is replaced, never passed on.
  const forwarded = (c: Context) => {
    const headers = new Headers(c.req.raw.headers);
    headers.delete(CLIENT_IP_HEADER);
    const ip = deps.clientIp(c);
    if (ip) headers.set(CLIENT_IP_HEADER, ip);
    return headers;
  };

  app.on(['GET', 'POST'], '/account/auth/*', async (c) => {
    // Consent goes through /account/oauth/consent, which checks the
    // workspace the person picked; Retainer never uses the post-login step.
    if (CLOSED_AUTH_PATHS.has(c.req.path)) {
      throw new AppError(404, 'not_found', `no route for ${c.req.method} ${c.req.path}`);
    }
    let request = new Request(c.req.raw, { headers: forwarded(c) });
    if (c.req.method === 'GET' && c.req.path === AUTHORIZE_PATH) {
      const url = new URL(request.url);
      const cli = cliConsent(url.search, deps.publicOrigin);
      if (cli) await ensureCliClient(sql, deps.publicOrigin);
      if (recorderConsent(url.searchParams, deps.publicOrigin))
        await ensureRecorderClient(sql, deps.publicOrigin);
      // A request that names no scope gets the client's registered scopes
      // (the agent scopes for a client with none). Every registered client
      // may ask for the identity scopes, so they are left out: only an app
      // sign-in may ask for them, by name.
      if (!url.searchParams.has('scope')) {
        const [client] = await sql<{ scopes: string[] | null }[]>`
          select scopes from oauth_clients where client_id=${url.searchParams.get('client_id') ?? ''}`;
        url.searchParams.set(
          'scope',
          (client?.scopes ?? AGENT_OAUTH_SCOPES)
            .filter((scope) => !IDENTITY_SCOPES.has(scope))
            .join(' '),
        );
        request = new Request(url, request);
      }
      // Signing in to a standalone app from its sidebar link: no consent
      // page, decided per request (extensions spec 8). Any other request for
      // the person's identity is refused here.
      const signIn = appSignInRequest(new URL(c.req.url).searchParams);
      // The app's own request arrives from its site without Retainer's
      // session cookie; Better Auth sends it to the sign-in page, which
      // comes back here with the cookie and the same parameters.
      const session = signIn ? await deps.auth.getSession(request.headers) : null;
      if (signIn && session) {
        const target = await appSignInTarget(sql, catalog, {
          userId: session.user.id,
          clientId: signIn.clientId,
          installationId: signIn.installationId,
          redirectUri: signIn.redirectUri,
        });
        if (!target)
          throw forbidden(
            'This app is not installed in a workspace you belong to, or it cannot sign you in.',
          );
        await recordAppSignIn(sql, {
          userId: session.user.id,
          clientId: signIn.clientId,
          workspaceId: target.workspaceId,
        });
        return deps.auth.forWorkspace(request, target.workspaceId);
      }
      // An address pinned to one workspace (4.7): Better Auth checks the
      // resource before anyone signs in, so it must exist and be linked to
      // the client by then. A client registering during this request is
      // linked by the client metadata document hook (auth.ts).
      const clients = url.searchParams.getAll('client_id');
      const pinned = pinnedRequest(
        url.searchParams.getAll('resource'),
        clients.length === 1 ? clients[0] : undefined,
        deps.publicOrigin,
      );
      if (pinned && !cli) await linkPinnedResource(sql, pinned);
    }
    if (c.req.method === 'POST' && [TOKEN_PATH, REVOKE_PATH].includes(c.req.path)) {
      const body = new URLSearchParams(await request.clone().text());
      const used = body.get(c.req.path === TOKEN_PATH ? 'refresh_token' : 'token');
      if (used) await endReusedRefreshToken(sql, used, c.req.path === REVOKE_PATH);
      const response = await deps.auth.handler(request);
      if (
        response.ok &&
        body.get('grant_type') === 'authorization_code' &&
        [CLI_CLIENT_ID, RECORDER_CLIENT_ID].includes(body.get('client_id') ?? '')
      ) {
        const issued = (await response.clone().json()) as { refresh_token?: string };
        if (issued.refresh_token) await replaceDeviceLogins(sql, issued.refresh_token);
      }
      return response;
    }
    return deps.auth.handler(request);
  });

  // RFC 8414: OAuth clients find the authorization server's metadata at the
  // root, with the issuer's path appended (accounts spec 4.6).
  for (const path of [
    '/.well-known/oauth-authorization-server/account/auth',
    '/.well-known/oauth-authorization-server',
  ]) {
    app.get(path, (c) => deps.auth.authServerMetadata(c.req.raw));
  }

  // What the sign-in page offers, before anyone is signed in: Google,
  // Microsoft or both, as the server is set up (accounts spec 4.1, 5).
  app.get('/account/providers', (c) => c.json({ providers: deps.auth.providers }));

  const account = new Hono<AccountsEnv>();
  const browserOnly = signedIn(deps);
  account.use('*', async (c, next) => {
    const authorization = c.req.header('authorization');
    const bearer = bearerToken(authorization);
    if (!bearer || !tokenNamesAudience(bearer, cliResource)) return browserOnly(c, next);
    if (!allowsCliAccountRoute(c.req.method, c.req.path))
      throw forbidden('The Retainer CLI cannot call this route.');
    const identity = await verifyAccountCliToken(sql, bearer, cliOAuthSettings(deps.publicOrigin));
    const [person] = await sql<{ id: string; name: string; email: string }[]>`
      select u.id, u.name, u.email from cli_logins l
      join users u on u.id=l.user_id and u.disabled_at is null
      join oauth_clients cl on cl.client_id=${CLI_CLIENT_ID} and cl.disabled is not true
      where l.id=${identity.loginId} and u.id=${identity.userId} and l.revoked_at is null`;
    if (!person) throw new AppError(401, 'unauthorized', 'This CLI login has ended; log in again.');
    const workspace = c.req.header(WORKSPACE_HEADER)?.toLowerCase();
    const approvalId = c.req.header('x-retainer-approval')?.toLowerCase();
    if ((workspace && !isUuid(workspace)) || (approvalId && !isUuid(approvalId)))
      throw new AppError(400, 'invalid_request', 'Use IDs for the workspace and approval headers.');
    const routeWorkspace = /^\/account\/workspaces\/([^/]+)/.exec(c.req.path)?.[1]?.toLowerCase();
    if (
      workspace &&
      (routeWorkspace
        ? workspace !== routeWorkspace
        : c.req.path.startsWith('/account/organizations/'))
    )
      throw new AppError(
        400,
        'wrong_workspace',
        'The workspace header does not match the route target.',
      );
    // Bind a workspace mutation to the grant available when the request entered.
    const target = workspace ?? routeWorkspace;
    const [window] =
      target && isUuid(target) && c.req.method !== 'GET'
        ? await sql<
            { id: string | null }[]
          >`select retainer_cli_window(${identity.userId},${identity.loginId},${target}) as id`
        : [];
    c.set('person', {
      ...person,
      cli: {
        ...identity,
        ...(window?.id ? { windowId: window.id } : {}),
        origin: deps.publicOrigin,
        ...(c.req.header('x-retainer-remote') === '1'
          ? {
              remote: {
                mailEnabled: deps.mailEnabled,
                reason:
                  new URLSearchParams(c.req.header('x-retainer-cli-reason') ?? '').get('reason') ??
                  undefined,
              },
            }
          : {}),
        ...(workspace ? { workspace } : {}),
        ...(approvalId ? { approvalId } : {}),
      },
    });
    c.header('Cache-Control', 'no-store');
    await next();
  });
  account.post('/passkeys/change-options', async (c) => {
    const session = c.get('session');
    if (!session) throw forbidden('Use Your account to manage passkeys.');
    const change = await readBody(c, passkeyChange);
    return c.json(
      await passkeyChangeOptions(
        sql,
        { userId: session.user.id, sessionId: session.session.id },
        change,
        deps.publicOrigin,
      ),
    );
  });
  account.post('/passkeys/:id/remove', async (c) => {
    const session = c.get('session');
    if (!session) throw forbidden('Use Your account to manage passkeys.');
    const proof = await readBody(c, proofSchema);
    await removePasskey(
      sql,
      { userId: session.user.id, sessionId: session.session.id },
      idParam(c),
      proof,
      deps.publicOrigin,
    );
    return c.body(null, 204);
  });
  account.post('/cli/actions', async (c) => {
    const person = c.get('person');
    const cli = person.cli;
    if (!cli?.workspace) throw forbidden('Use a CLI login with a workspace.');
    const workspaceId = cli.workspace;
    const { operation, id } = await readBody(
      c,
      z.strictObject({
        operation: z.enum(['archive job plan', 'enable extension', 'remove extension']),
        id: z.uuid(),
      }),
    );
    return c.json(
      await sql.begin(async (tx) => {
        await lockWorkspaceOrganization(tx, workspaceId);
        const { role } = await people.workspaceAccess(tx, person, workspaceId);
        if (role !== 'admin' && (role !== 'editor' || operation !== 'archive job plan'))
          throw forbidden('This action requires workspace admin access.');
        await lockCliLogin(tx, cli);
        const name = await inWorkspaceApp(tx, workspaceId, () =>
          actionTargetName(tx, catalog, operation, id, person.id, role === 'admin'),
        );
        if (name === undefined) throw notFound('action target');
        return createApproval(
          tx,
          cli,
          { workspaceId },
          'action',
          { operation, arguments: { id: id.toLowerCase(), name } },
          deps.publicOrigin,
          cli.remote,
        );
      }),
      201,
    );
  });
  account.post('/cli/remote-links', async (c) => {
    const person = c.get('person');
    const cli = person.cli;
    if (!cli?.workspace) throw forbidden('Use a CLI login with a workspace.');
    const workspaceId = cli.workspace;
    const { screen, reason } = await readBody(
      c,
      z.strictObject({ screen: remoteScreen, reason: z.string().max(1000) }),
    );
    return c.json(
      await sql.begin(async (tx) => {
        await lockWorkspaceOrganization(tx, workspaceId);
        await people.workspaceAccess(tx, person, workspaceId);
        await lockCliLogin(tx, cli);
        const { slug } = await getWorkspace(tx, workspaceId);
        const url = deps.publicOrigin + screenPath(screen, workspaceId, slug);
        const expiresAt = await screenExpiry(tx, screen, person.id, (read) =>
          inWorkspaceApp(tx, workspaceId, read),
        );
        await queueCliRequest(
          tx,
          cli,
          { workspaceId },
          { reason, mailEnabled: deps.mailEnabled },
          {
            origin: deps.publicOrigin,
            url,
            operation: `${screen.screen} (${screen.target})`,
            expiresAt: expiresAt?.toISOString(),
          },
        );
        return { url };
      }),
      201,
    );
  });
  account.post('/cli/approvals', async (c) => {
    const person = c.get('person');
    if (!person.cli) throw forbidden('Only a CLI login can start an elevation.');
    const body = await readBody(
      c,
      z.strictObject({
        workspaceIds: z.array(z.uuid()).min(1).max(50).optional(),
        organizationId: z.uuid().optional(),
        minutes: z.number().int().min(1).max(720).optional(),
        unattended: z.boolean().optional(),
        reason: z.string().trim().max(1000).optional(),
      }),
    );
    const { organizationId } = body;
    const workspaceIds = body.workspaceIds && [...new Set(body.workspaceIds)].sort();
    if (!body.unattended && body.minutes)
      throw new AppError(
        400,
        'invalid_request',
        'Only unattended work has a length. A window ends an hour after its last use, and after 8 hours at most.',
      );
    if (body.unattended) {
      requireMail(deps.mailEnabled);
      if (workspaceIds?.length !== 1 || organizationId || !body.reason)
        throw new AppError(
          400,
          'invalid_request',
          'Unattended work requires one workspace and a reason.',
        );
    }
    if (!workspaceIds === !organizationId)
      throw new AppError(400, 'invalid_request', 'Choose workspaces or one organization.');
    if (person.cli.workspace && !workspaceIds?.includes(person.cli.workspace))
      throw new AppError(
        400,
        'wrong_workspace',
        'The workspace header does not match the approval target.',
      );
    const identity = person.cli;
    return c.json(
      await sql.begin(async (tx) => {
        if (workspaceIds) {
          // Organizations are locked in one order, so two requests can't wait on each other.
          const found = await tx<{ id: string }[]>`
            select id from workspaces where id = any(${workspaceIds}) order by organization_id, id`;
          if (found.length !== workspaceIds.length) throw notFound('workspace');
          for (const { id } of found) {
            await lockWorkspaceOrganization(tx, id);
            await people.workspaceAccess(tx, person, id);
          }
          return startElevation(
            tx,
            identity,
            workspaceIds.map((workspaceId) => ({ workspaceId })),
            body.unattended ? (body.minutes ?? 120) : undefined,
            body.reason,
            deps.publicOrigin,
            identity.remote,
            body.unattended,
          );
        }
        if (!organizationId) throw notFound('organization');
        await lockOrganization(tx, organizationId);
        await people.requireOrganizationManager(tx, person, organizationId);
        return startElevation(
          tx,
          identity,
          [{ organizationId }],
          undefined,
          body.reason,
          deps.publicOrigin,
          identity.remote,
        );
      }),
      201,
    );
  });
  account.get('/cli/approvals/:id', async (c) => {
    const person = c.get('person');
    const id = idParam(c);
    return c.json(
      person.cli
        ? await approvalStatus(sql, person.cli, id)
        : await approvalForBrowser(sql, person.id, id, deps.publicOrigin),
    );
  });
  account.post('/cli/approvals/:id/decide', async (c) => {
    const session = c.get('session');
    if (!session) throw forbidden('Open the approval in your browser.');
    const { allow, assertion } = await readBody(
      c,
      z.strictObject({
        allow: z.boolean(),
        assertion: assertionSchema.optional(),
      }),
    );
    return c.json(
      await decideApproval(
        sql,
        session,
        idParam(c),
        allow,
        deps.publicOrigin,
        assertion,
        deps.mailEnabled,
      ),
    );
  });
  account.post('/cli/approvals/:id/end', async (c) => {
    const person = c.get('person');
    await endElevation(sql, person.id, idParam(c), person.cli?.loginId);
    return c.body(null, 204);
  });
  account.delete('/cli/login', async (c) => {
    const { cli } = c.get('person');
    if (!cli) throw forbidden('Only a CLI login can log itself out here.');
    await revokeCliLogin(sql, cli);
    return c.body(null, 204);
  });
  account.get('/', async (c) => {
    const person = c.get('person');
    const session = c.get('session');
    const [account, elevations, staffGrant, login] = await Promise.all([
      describeAccount(sql, person),
      openElevations(sql, person.id, person.cli?.loginId),
      deps.platformAdmin && !deps.restricted && session
        ? currentStaffGrant(sql, { userId: person.id, sessionId: session.session.id })
        : undefined,
      person.cli
        ? sql<{ trusted: boolean }[]>`
            select trusted_at is not null as trusted from cli_logins where id=${person.cli.loginId}`
        : undefined,
    ]);
    return c.json({
      ...account,
      ...(login ? { canActForYou: !!login[0]?.trusted } : {}),
      providers: deps.auth.providers,
      ...(person.cli || elevations.length ? { elevations } : {}),
      ...(deps.hostedOnboarding ? { hostedOnboarding: true } : {}),
      ...(staffGrant ? { platformAdmin: true } : {}),
    });
  });

  account.patch('/preferences', async (c) => {
    const session = c.get('session');
    if (!session) throw forbidden('Use Your account to change preferences.');
    const { uiLanguage } = await readBody(c, z.strictObject({ uiLanguage: uiLanguageSchema }));
    const [saved] = await sql<{ uiLanguage: UiLanguage }[]>`
      update users set ui_language = ${uiLanguage}, updated_at = now()
      where id = ${session.user.id} and disabled_at is null
      returning ui_language as "uiLanguage"`;
    if (!saved) throw new AppError(401, 'unauthorized', 'sign in first');
    return c.json(saved);
  });

  if (deps.platformAdmin && !deps.restricted) {
    account.get('/platform-admin/workspaces', async (c) => {
      const session = c.get('session');
      if (!session) throw staffAccessLost();
      const query = platformDirectoryQuery.safeParse(c.req.query());
      if (!query.success) throw zodError(query.error);
      return c.json(
        await staffDirectory(
          sql,
          {
            userId: session.user.id,
            sessionId: session.session.id,
          },
          query.data,
        ),
      );
    });
    account.get('/platform-admin/workspaces/:id', async (c) => {
      const session = c.get('session');
      if (!session) throw staffAccessLost();
      const { workspace } = await resolveStaffWorkspace(
        sql,
        {
          userId: session.user.id,
          sessionId: session.session.id,
        },
        { workspaceId: idParam(c) },
        false,
      );
      return c.json({ workspace });
    });
    account.post('/platform-admin/enter', async (c) => {
      const session = c.get('session');
      if (!session) throw staffAccessLost();
      return c.json(
        await resolveStaffWorkspace(
          sql,
          {
            userId: session.user.id,
            sessionId: session.session.id,
          },
          await readBody(c, platformWorkspaceTarget),
          true,
        ),
      );
    });
  }

  // Workspaces
  account.get('/templates', (c) => c.json({ templates: listTemplates([]) }));
  if (deps.hostedOnboarding) {
    account.post('/onboarding/workspace', async (c) => {
      const body = await readBody(
        c,
        z.strictObject({
          skipInvitation: z.boolean().default(false),
          template: z.string().min(1).max(100).optional(),
          oauthQuery: z.string().min(1).max(8192).optional(),
        }),
      );
      if (body.oauthQuery) await requireCurrentAuthorization(deps.auth, body.oauthQuery);
      return c.json({
        workspace: await people.ensureDefaultWorkspace(
          sql,
          c.get('person'),
          body.skipInvitation,
          deps.publicOrigin,
          body.template,
        ),
      });
    });
  }
  account.post('/workspaces', async (c) => {
    const body = await readBody(
      c,
      named.extend({ template: z.string().optional(), organizationId: z.uuid().optional() }),
    );
    return c.json(
      await people.createWorkspaceFor(
        sql,
        c.get('person'),
        body,
        deps.hostedOnboarding ? deps.publicOrigin : undefined,
      ),
      201,
    );
  });
  account.patch('/workspaces/:id', async (c) => {
    const { name } = await readBody(c, named);
    return c.json(await people.renameWorkspace(sql, c.get('person'), idParam(c), name));
  });
  account.delete('/workspaces/:id', async (c) => {
    const { name } = await readBody(c, named);
    return c.json(
      await people.deleteWorkspace(
        sql,
        c.get('person'),
        idParam(c),
        name,
        deps.extensionCatalog?.runtime,
      ),
    );
  });
  account.get('/workspaces/:id/members', async (c) =>
    c.json(await people.listWorkspaceMembers(sql, c.get('person'), idParam(c))),
  );
  account.put('/workspaces/:id/members/:userId', async (c) => {
    const body = await readBody(c, role);
    const [id, userId] = [idParam(c), idParam(c, 'userId')];
    await people.setWorkspaceRole(sql, c.get('person'), id, userId, body.role);
    return c.body(null, 204);
  });
  account.delete('/workspaces/:id/members/:userId', async (c) => {
    const [id, userId] = [idParam(c), idParam(c, 'userId')];
    await people.removeFromWorkspace(sql, c.get('person'), id, userId);
    return c.body(null, 204);
  });
  account.get('/workspaces/:id/keys', async (c) =>
    c.json({ keys: await people.listWorkspaceKeys(sql, c.get('person'), idParam(c)) }),
  );
  account.post('/workspaces/:id/keys', async (c) => {
    const body = await readBody(
      c,
      named.extend({ access: z.string(), worksForMe: z.boolean().optional() }),
    );
    return c.json(await people.createWorkspaceKey(sql, c.get('person'), idParam(c), body), 201);
  });
  account.delete('/workspaces/:id/keys/:keyId', async (c) => {
    const [id, keyId] = [idParam(c), idParam(c, 'keyId')];
    await people.revokeWorkspaceKey(sql, c.get('person'), id, keyId);
    return c.body(null, 204);
  });

  // Organizations
  account.get('/organizations/:id', async (c) =>
    c.json(await people.describeOrganization(sql, c.get('person'), idParam(c))),
  );
  account.patch('/organizations/:id', async (c) => {
    const { name } = await readBody(c, named);
    await people.renameOrganization(sql, c.get('person'), idParam(c), name);
    return c.body(null, 204);
  });
  account.delete('/organizations/:id', async (c) => {
    await people.deleteOrganization(sql, c.get('person'), idParam(c));
    return c.body(null, 204);
  });
  account.patch('/organizations/:id/members/:userId', async (c) => {
    const body = await readBody(c, role);
    const [id, userId] = [idParam(c), idParam(c, 'userId')];
    await people.setOrganizationRole(sql, c.get('person'), id, userId, body.role);
    return c.body(null, 204);
  });
  account.delete('/organizations/:id/members/:userId', async (c) => {
    const [id, userId] = [idParam(c), idParam(c, 'userId')];
    await people.removeFromOrganization(sql, c.get('person'), id, userId);
    return c.body(null, 204);
  });

  account.get('/organizations/:id/invitations', async (c) => {
    const id = idParam(c);
    await people.requireOrganizationManager(sql, c.get('person'), id);
    return c.json({ invitations: await people.pendingInvitations(sql, id) });
  });

  // Invitations: the link is built here, so the web app only shows it.
  account.post('/organizations/:id/invitations', async (c) => {
    const body = await readBody(
      c,
      z.object({
        email: z.string().max(320),
        role: z.string(),
        workspaces: z
          .array(z.object({ workspaceId: z.uuid(), role: z.string() }))
          .max(100)
          .default([]),
      }),
    );
    const created = await people.createInvitation(sql, c.get('person'), idParam(c), body);
    const link = `${deps.publicOrigin}/app/invite/${created.token}`;
    return c.json({ id: created.id, link, expiresAt: created.expiresAt }, 201);
  });
  account.delete('/organizations/:id/invitations/:invitationId', async (c) => {
    const [id, invitationId] = [idParam(c), idParam(c, 'invitationId')];
    await people.revokeInvitation(sql, c.get('person'), id, invitationId);
    return c.body(null, 204);
  });
  account.get('/invitations/:token', async (c) =>
    c.json(await people.previewInvitation(sql, c.get('person'), c.req.param('token'))),
  );
  account.post('/invitations/:token/accept', async (c) =>
    c.json(await people.acceptInvitation(sql, c.get('person'), c.req.param('token'))),
  );

  // Connecting an app over OAuth (4.7): the consent page's requests.
  account.get('/oauth/client', async (c) => {
    const clientId = c.req.query('client_id') ?? '';
    const [client] = await sql<
      { name: string | null; uri: string | null; onboarding_workspace_id: string | null }[]
    >`
      select name, uri, onboarding_workspace_id from oauth_clients where client_id = ${clientId} and disabled is not true`;
    if (!client)
      throw new AppError(404, 'not_found', 'This app is not known; start again from it.');
    return c.json({
      clientId,
      name: client.name ?? clientId,
      uri: client.uri,
      ...(client.onboarding_workspace_id ? { workspaceId: client.onboarding_workspace_id } : {}),
    });
  });
  account.get('/oauth/installations', async (c) => {
    const parsed = z
      .object({ workspaceId: z.uuid(), client_id: z.string().min(1).max(2048) })
      .safeParse(c.req.query());
    if (!parsed.success) throw zodError(parsed.error);
    const query = parsed.data;
    return c.json(
      await installationOptions(
        sql,
        c.get('person'),
        query.workspaceId,
        query.client_id,
        deps.extensionCatalog,
      ),
    );
  });
  account.post('/oauth/consent', async (c) => {
    const body = await readBody(
      c,
      z.object({
        oauth_query: z.string().min(1).max(8192),
        accept: z.boolean(),
        workspaceId: z.uuid().optional(),
        installationId: z.uuid().optional(),
        expectedGeneration: z.number().int().positive().optional(),
        recorderSchedule: z.literal(true).optional(),
        recorderLinkedIn: z.literal(true).optional(),
        /** "Can act for me" (agent-trust spec 5), with the passkey proof if they have one. */
        trust: z.boolean().optional(),
        proof: proofSchema.optional(),
      }),
    );
    const session = browserSession(c);
    const present = (tx: Tx, { oauth_query, workspaceId, proof }: typeof body) =>
      requirePresence(
        tx,
        session,
        { kind: 'consent', oauth_query, ...(workspaceId ? { workspaceId } : {}) },
        deps.publicOrigin,
        proof,
      );
    const cli = cliConsent(body.oauth_query, deps.publicOrigin);
    const recorder = recorderConsent(new URLSearchParams(body.oauth_query), deps.publicOrigin);
    if (cli || recorder || deps.hostedOnboarding || body.trust !== undefined)
      await requireCurrentAuthorization(deps.auth, body.oauth_query);
    const { accept, workspaceId } = body;
    if (accept && !workspaceId && !cli) {
      throw new AppError(400, 'invalid_request', 'pick the workspace to connect');
    }
    const headers = forwarded(c);
    headers.set('content-type', 'application/json');
    headers.delete('content-length');
    const request = new Request(`${deps.publicOrigin}/account/auth/oauth2/consent`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ accept, oauth_query: body.oauth_query }),
    });
    if (cli) {
      if (workspaceId || body.installationId || body.expectedGeneration)
        throw new AppError(400, 'invalid_request', 'CLI consent belongs to the account.');
      if (!accept) return deps.auth.handler(request);
      const userId = c.get('person').id;
      return recordCliLogin(
        sql,
        userId,
        cli,
        (id) => deps.auth.forWorkspace(request, id),
        body.trust
          ? {
              present: (tx) => present(tx, body),
              recorded: (tx) =>
                mailTrusted(
                  tx,
                  userId,
                  `Retainer CLI on ${cli.machineName}`,
                  null,
                  deps.publicOrigin,
                ),
            }
          : undefined,
      );
    }
    if (!accept || !workspaceId) return deps.auth.handler(request);
    if (recorder) {
      if (body.installationId || body.expectedGeneration)
        throw new AppError(
          400,
          'invalid_request',
          'Recorder consent belongs to the selected workspace.',
        );
      const linkedIn = body.recorderLinkedIn === true;
      return connections.recordConsent(
        sql,
        c.get('person'),
        workspaceId,
        () =>
          deps.auth.recordRecorderConsent(
            request,
            workspaceId,
            { schedule: body.recorderSchedule === true, linkedIn },
            recorder.device,
          ),
        linkedIn,
      );
    }
    // An app sign-in never shows this page; nothing else may ask for identity.
    if (appSignInRequest(new URLSearchParams(body.oauth_query)))
      throw new AppError(400, 'invalid_request', 'Open the app from Retainer to sign in to it.');
    const grant = installationRequest(body.oauth_query, deps.publicOrigin);
    if (grant) {
      if (!body.installationId || !body.expectedGeneration)
        throw new AppError(400, 'invalid_request', 'pick the reviewed installation to connect');
      return consentInstallation({
        sql,
        person: c.get('person'),
        workspaceId,
        installationId: body.installationId,
        expectedGeneration: body.expectedGeneration,
        grant,
        ...(deps.extensionCatalog ? { catalog: deps.extensionCatalog } : {}),
        record: (referenceId) => deps.auth.forWorkspace(request, referenceId),
      });
    }
    if (body.installationId || body.expectedGeneration)
      throw new AppError(400, 'invalid_request', 'MCP uses a separate person connection');
    const clientId = new URLSearchParams(body.oauth_query).get('client_id');
    const [client] = await sql<{ onboarding_workspace_id: string | null }[]>`
      select onboarding_workspace_id from oauth_clients where client_id = ${clientId}`;
    if (client?.onboarding_workspace_id && client.onboarding_workspace_id !== workspaceId) {
      throw new AppError(
        400,
        'wrong_workspace',
        'This setup prompt connects to a different workspace.',
      );
    }
    // An address pinned to one workspace connects only to it (4.7).
    const pinned = pinnedWorkspaceOfResources(
      new URLSearchParams(body.oauth_query).getAll('resource'),
      deps.publicOrigin,
    );
    if (pinned && pinned !== workspaceId) {
      throw new AppError(
        400,
        'wrong_workspace',
        "This connection's address is for a different workspace.",
      );
    }
    const query = new URLSearchParams(body.oauth_query);
    const scopes = query.get('scope')?.split(' ') ?? AGENT_OAUTH_SCOPES;
    if (body.trust && (!clientId || !scopes.includes('write')))
      throw forbidden('Only an app that can write can act for you.');
    return connections.recordConsent(
      sql,
      c.get('person'),
      workspaceId,
      () => deps.auth.forWorkspace(request, workspaceId),
      false,
      clientId
        ? {
            clientId,
            on: body.trust === true,
            origin: deps.publicOrigin,
            present: (tx) => present(tx, body),
          }
        : undefined,
    );
  });

  // Connected apps (5.1)
  account.get('/connections', async (c) =>
    c.json({ connections: await connections.listMyConnections(sql, c.get('person')) }),
  );
  account.post('/trust/options', async (c) =>
    c.json(
      await trustOptions(sql, browserSession(c), await readBody(c, trustTarget), deps.publicOrigin),
    ),
  );
  account.put('/connections/:connectionId/trust', async (c) => {
    const change = await readBody(c, trustChange);
    await setConnectionTrust(
      sql,
      c.get('person'),
      browserSession(c),
      idParam(c, 'connectionId'),
      change,
      deps.publicOrigin,
    );
    return c.body(null, 204);
  });
  account.put('/workspaces/:id/whatsapp/trust', async (c) => {
    const change = await readBody(c, trustChange);
    await setWhatsAppTrust(
      sql,
      c.get('person'),
      browserSession(c),
      idParam(c),
      change,
      deps.publicOrigin,
    );
    return c.body(null, 204);
  });
  account.delete('/connections/:connectionId', async (c) => {
    await connections.disconnect(sql, c.get('person'), idParam(c, 'connectionId'));
    return c.body(null, 204);
  });
  account.get('/workspaces/:id/connections', async (c) =>
    c.json(await connections.listWorkspaceConnections(sql, c.get('person'), idParam(c))),
  );
  account.delete('/workspaces/:id/connections/:connectionId', async (c) => {
    const [id, connectionId] = [idParam(c), idParam(c, 'connectionId')];
    await connections.disconnect(sql, c.get('person'), connectionId, id);
    return c.body(null, 204);
  });

  app.route('/account', account);
  return app;
}

/** Only the person's own browser turns trust on, never a CLI login. */
function browserSession(c: Context<AccountsEnv>) {
  const session = c.get('session');
  if (!session) throw forbidden('Open Your account in your browser.');
  return { userId: session.user.id, sessionId: session.session.id };
}

async function requireCurrentAuthorization(auth: Auth, query: string) {
  if (!(await auth.validOAuthQuery(query))) {
    throw new AppError(
      400,
      'expired_authorization',
      'This authorization link expired. Start the connection again in your agent.',
    );
  }
}

const AUTHORIZE_PATH = '/account/auth/oauth2/authorize';

/** Where a client presents a refresh token. */
const TOKEN_PATH = '/account/auth/oauth2/token';
const REVOKE_PATH = '/account/auth/oauth2/revoke';

/**
 * Better Auth routes Retainer does not expose. Consent goes through
 * /account/oauth/consent. A second provider joins a person only at sign-in,
 * under the verified-address rule (auth.ts), so the routes that link and
 * unlink provider accounts by hand stay closed.
 */
const CLOSED_AUTH_PATHS = new Set([
  '/account/auth/oauth2/consent',
  '/account/auth/oauth2/continue',
  '/account/auth/link-social',
  '/account/auth/unlink-account',
  '/account/auth/passkey/delete-passkey',
]);

/**
 * Requires a signed-in person who is not disabled, and the web app's CSRF
 * header on anything that changes data. An API key is refused outright.
 */
function signedIn(deps: AccountsDeps) {
  return createMiddleware<AccountsEnv>(async (c, next) => {
    if (c.req.header('authorization') !== undefined) {
      throw new AppError(
        403,
        'forbidden',
        'account routes take a signed-in person, not an API key or token',
      );
    }
    if (!['GET', 'HEAD', 'OPTIONS'].includes(c.req.method)) requireWebHeader(c, deps.publicOrigin);
    const found = await deps.auth.getSession(c.req.raw.headers);
    if (!found || found.user.disabledAt) throw new AppError(401, 'unauthorized', 'sign in first');
    c.set('session', found);
    c.set('person', { id: found.user.id, name: found.user.name, email: found.user.email });
    c.header('Cache-Control', 'no-store');
    await next();
  });
}

export type AccountWorkspace = {
  id: string;
  slug: string;
  name: string;
  role: WorkspaceRole;
};

export type AccountOrganization = {
  id: string;
  name: string;
  role: OrganizationRole;
  workspaces: AccountWorkspace[];
};

export type AccountDescription = {
  user: Person & { uiLanguage: UiLanguage | null };
  organizations: AccountOrganization[];
  /** Invitations sent to the person's address that they have not accepted. */
  invitations: Awaited<ReturnType<typeof people.invitationsFor>>;
};

/**
 * The person, their organizations and the workspaces they can reach in each,
 * with their effective role (4.3). A workspace being deleted is left out.
 */
export async function describeAccount(sql: Sql, person: Person): Promise<AccountDescription> {
  const [rows, invitations, [preferences]] = await Promise.all([
    sql<
      {
        organization_id: string;
        organization_name: string;
        organization_role: OrganizationRole;
        workspace_id: string | null;
        slug: string | null;
        workspace_name: string | null;
        workspace_role: WorkspaceRole | null;
      }[]
    >`
    select o.id as organization_id, o.name as organization_name,
      om.role as organization_role,
      w.id as workspace_id, w.slug, w.name as workspace_name,
      wm.role as workspace_role
    from organization_members om
    join organizations o on o.id = om.organization_id
    left join workspaces w
      on w.organization_id = o.id and w.deletion_scheduled_at is null
    left join workspace_members wm on wm.workspace_id = w.id and wm.user_id = om.user_id
    where om.user_id = ${person.id}
    order by o.created_at, o.id, w.name, w.id`,
    people.invitationsFor(sql, person),
    sql<
      { ui_language: UiLanguage | null }[]
    >`select ui_language from users where id = ${person.id}`,
  ]);
  const organizations = new Map<string, AccountOrganization>();
  for (const row of rows) {
    let organization = organizations.get(row.organization_id);
    if (!organization) {
      organization = {
        id: row.organization_id,
        name: row.organization_name,
        role: row.organization_role,
        workspaces: [],
      };
      organizations.set(row.organization_id, organization);
    }
    const role = effectiveWorkspaceRole(row.organization_role, row.workspace_role);
    if (row.workspace_id && row.slug && row.workspace_name && role) {
      organization.workspaces.push({
        id: row.workspace_id,
        slug: row.slug,
        name: row.workspace_name,
        role,
      });
    }
  }
  return {
    user: {
      id: person.id,
      name: person.name,
      email: person.email,
      uiLanguage: preferences?.ui_language ?? null,
    },
    organizations: [...organizations.values()],
    invitations,
  };
}
