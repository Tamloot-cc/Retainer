import type {
  Actor,
  AgentTrigger,
  CoreRole,
  ExtensionRunFieldStatus,
  FieldSettings,
  FieldType,
  JobBulkPrepareInput,
  JobBulkStartReceipt,
  JobPlanRules,
  JobPreviewEvidence,
  JobRecordActionConfig,
  ObjectClass,
  OrganizationRole,
  PageAnswer,
  PageFile,
  SchemaChangeStatus,
  SchemaIssue,
  SchemaOwner,
  SchemaStatus,
  SimpleSidebarSelection,
  WorkspaceBindingsDiff,
  WorkspaceBindingsInput,
  WorkspaceRole,
} from '@retainer/shared';
import { sql } from 'drizzle-orm';
import {
  type AnyPgColumn,
  bigint,
  boolean,
  check,
  customType,
  date,
  doublePrecision,
  foreignKey,
  index,
  integer,
  jsonb,
  numeric,
  type PgTableExtraConfigValue,
  pgPolicy,
  pgTable,
  primaryKey,
  real,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import type { SetupProgress } from './automation-parts.js';

// Constraints Drizzle cannot express live in the custom migration
// drizzle/0001_security.sql: composite foreign keys that SET NULL a single
// column, the runtime role and its grants, row-level security policies and
// the API-key lookup function.

const tsvector = customType<{ data: string }>({
  dataType: () => 'tsvector',
});

// Time-ordered (Postgres 18): new rows land at the end of the primary key index.
const id = () => uuid('id').primaryKey().default(sql`uuidv7()`);
const createdAt = () => timestamp('created_at', { withTimezone: true }).notNull().defaultNow();
const updatedAt = () =>
  timestamp('updated_at', { withTimezone: true })
    .notNull()
    .defaultNow()
    .$onUpdate(() => new Date());
const deletedAt = () => timestamp('deleted_at', { withTimezone: true });
const workspaceId = () =>
  uuid('workspace_id')
    .notNull()
    .references(() => workspaces.id, { onDelete: 'cascade' });

/**
 * Tenant foreign keys include `workspace_id`, so a row can only reference a
 * parent in its own workspace. Every parent has a unique `(workspace_id, id)`.
 */
function tenantFk(
  name: string,
  columns: [AnyPgColumn, AnyPgColumn],
  parent: [AnyPgColumn, AnyPgColumn],
) {
  return foreignKey({ name, columns, foreignColumns: parent }).onDelete('cascade');
}

// ---------------------------------------------------------------------------
// Tenancy and auth
// ---------------------------------------------------------------------------

export type AppliedTemplate = { name: string; version: number; appliedAt: string };

/** What a reviewer of a binding change sees, and the identities approval rechecks. */
export type WorkspaceBindingsReview = {
  from: WorkspaceBindingsInput | null;
  existingTargets: (string | null)[];
  diff: WorkspaceBindingsDiff;
};

export type WorkspaceSettings = {
  /** Agent assertions below this confidence wait for review (rule 2.3). */
  confidenceThreshold?: number;
  /** An IANA time zone; job schedules are read in it. UTC when unset. */
  timeZone?: string;
  simpleSidebar?: SimpleSidebarSelection;
};

// ---------------------------------------------------------------------------
// People and organizations (docs/specs/accounts-and-access.md 4.2)
//
// Not tenant tables. Like api_keys they have row-level security on, with no
// policy and no grants for the runtime role (drizzle/0025_accounts_security).
// ---------------------------------------------------------------------------

const timestamptz = (name: string) => timestamp(name, { withTimezone: true });

/**
 * Better Auth's tables, as plain Drizzle definitions that import nothing from
 * it. The keys are Better Auth's field names; the `accounts` module maps its
 * models onto these tables. Columns follow this schema's naming instead of
 * its generated camelCase and naive timestamps.
 */
export const users = pgTable(
  'users',
  {
    id: id(),
    name: text('name').notNull(),
    email: text('email').notNull().unique(),
    emailVerified: boolean('email_verified').notNull().default(false),
    image: text('image'),
    /** Set by an operator. A disabled person has no session and no access. */
    disabledAt: timestamptz('disabled_at'),
    uiLanguage: text('ui_language').$type<'en' | 'he'>(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [check('users_ui_language', sql`${t.uiLanguage} in ('en', 'he')`)],
);

/** Installation authority. Only the operator changes grant periods. */
export const platformAdminGrants = pgTable(
  'platform_admin_grants',
  {
    id: id(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    grantedAt: createdAt(),
    revokedAt: timestamptz('revoked_at'),
  },
  (t) => [
    uniqueIndex('platform_admin_active_grant').on(t.userId).where(sql`${t.revokedAt} is null`),
    index('platform_admin_grants_user_idx').on(t.userId),
  ],
).enableRLS();

/** Retain audit identifiers even when a workspace or user is deleted. */
export const platformAdminAudit = pgTable(
  'platform_admin_audit',
  {
    id: id(),
    action: text('action').notNull(),
    userId: uuid('user_id').notNull(),
    grantId: uuid('grant_id').notNull(),
    workspaceId: uuid('workspace_id'),
    sessionId: uuid('session_id'),
    operator: text('operator'),
    at: timestamptz('at').notNull().default(sql`clock_timestamp()`),
  },
  (t) => [
    check(
      'platform_admin_audit_action',
      sql`(${t.action} in ('grant', 'revoke') and ${t.operator} is not null and ${t.workspaceId} is null and ${t.sessionId} is null) or (${t.action} = 'enter' and ${t.operator} is null and ${t.workspaceId} is not null and ${t.sessionId} is not null)`,
    ),
    index('platform_admin_audit_grant_idx').on(t.grantId, t.at),
    index('platform_admin_audit_entry_idx')
      .on(t.grantId, t.sessionId, t.workspaceId)
      .where(sql`${t.action} = 'enter'`),
  ],
).enableRLS();

/** Sessions hold Better Auth's raw token; the signed cookie protects it (4.4). */
export const sessions = pgTable(
  'sessions',
  {
    id: id(),
    token: text('token').notNull().unique(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    expiresAt: timestamptz('expires_at').notNull(),
    ipAddress: text('ip_address'),
    userAgent: text('user_agent'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [index('sessions_user_idx').on(t.userId)],
);

/**
 * A sign-in method linked to a person: their Google or Microsoft account, by
 * the provider's own ID. At most one of each per person (accounts spec 4.4).
 */
export const authAccounts = pgTable(
  'auth_accounts',
  {
    id: id(),
    /** The provider's stable ID for the person: Google's subject, Microsoft's object ID. */
    accountId: text('account_id').notNull(),
    providerId: text('provider_id').notNull(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    accessToken: text('access_token'),
    refreshToken: text('refresh_token'),
    idToken: text('id_token'),
    accessTokenExpiresAt: timestamptz('access_token_expires_at'),
    refreshTokenExpiresAt: timestamptz('refresh_token_expires_at'),
    scope: text('scope'),
    /** Unused: there are no passwords. Better Auth's model has the column. */
    password: text('password'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    unique('auth_accounts_provider_account_uq').on(t.providerId, t.accountId),
    // Also serves lookups by user_id alone.
    unique('auth_accounts_user_provider_uq').on(t.userId, t.providerId),
  ],
);

/** Short-lived values Better Auth checks once, such as OAuth state. */
export const authVerifications = pgTable(
  'auth_verifications',
  {
    id: id(),
    identifier: text('identifier').notNull(),
    value: text('value').notNull(),
    expiresAt: timestamptz('expires_at').notNull(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [index('auth_verifications_identifier_idx').on(t.identifier)],
);

export const passkeys = pgTable(
  'passkeys',
  {
    id: id(),
    name: text('name'),
    publicKey: text('public_key').notNull(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    credentialID: text('credential_id').notNull().unique(),
    counter: integer('counter').notNull(),
    deviceType: text('device_type').notNull(),
    backedUp: boolean('backed_up').notNull(),
    transports: text('transports'),
    aaguid: text('aaguid'),
    createdAt: timestamptz('created_at').defaultNow(),
  },
  (t) => [index('passkeys_user_idx').on(t.userId)],
);

/** Browser-approved, person-bound CLI sign-ins. */
export const cliLogins = pgTable(
  'cli_logins',
  {
    id: id(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    machineName: text('machine_name').notNull(),
    /** The CLI installation: its next login replaces this one. */
    deviceId: uuid('device_id'),
    createdAt: createdAt(),
    revokedAt: timestamptz('revoked_at'),
    /** "Can act for me", in every workspace the person can open (agent-trust spec 5). */
    trustedAt: timestamptz('trusted_at'),
  },
  (t) => [index('cli_logins_user_idx').on(t.userId)],
).enableRLS();

export const cliApprovals = pgTable(
  'cli_approvals',
  {
    id: id(),
    loginId: uuid('login_id')
      .notNull()
      .references(() => cliLogins.id, { onDelete: 'cascade' }),
    kind: text('kind').notNull(),
    workspaceId: uuid('workspace_id').references(() => workspaces.id, { onDelete: 'cascade' }),
    organizationId: uuid('organization_id').references(() => organizations.id, {
      onDelete: 'cascade',
    }),
    action: jsonb('action').notNull(),
    actionHash: text('action_hash').notNull(),
    resultId: uuid('result_id'),
    status: text('status').notNull().default('pending'),
    /** An approved window ends an hour after its last use: each use moves this (agent-trust spec 8). */
    expiresAt: timestamptz('expires_at').notNull(),
    /** The latest a used window can last. Null for one with a fixed length. */
    endsAt: timestamptz('ends_at'),
    /** Windows asked for together, one per workspace, and decided together. */
    bundleId: uuid('bundle_id'),
    decidedBy: uuid('decided_by').references(() => users.id, { onDelete: 'set null' }),
    decidedAt: timestamptz('decided_at'),
    createdAt: createdAt(),
  },
  (t) => [
    index('cli_approvals_bundle_idx').on(t.bundleId).where(sql`${t.bundleId} is not null`),
    check('cli_approvals_kind', sql`${t.kind} in ('elevation', 'action')`),
    check(
      'cli_approvals_status',
      sql`${t.status} in ('pending', 'approved', 'denied', 'used', 'ended', 'expired')`,
    ),
    check('cli_approvals_target', sql`num_nonnulls(${t.workspaceId}, ${t.organizationId}) = 1`),
    index('cli_approvals_login_idx').on(t.loginId),
    index('cli_approvals_workspace_idx').on(t.workspaceId),
    index('cli_approvals_organization_idx').on(t.organizationId),
    index('cli_approvals_decided_by_idx').on(t.decidedBy),
  ],
).enableRLS();

/** Account mail is private to the control worker. */
export const cliMail = pgTable(
  'cli_mail',
  {
    id: id(),
    recipient: text('recipient').notNull(),
    subject: text('subject').notNull(),
    body: text('body').notNull(),
    link: text('link').notNull(),
    accountLink: text('account_link'),
    dueAt: timestamptz('due_at').notNull().defaultNow(),
    sentAt: timestamptz('sent_at'),
  },
  (t) => [
    index('cli_mail_due_idx').on(t.dueAt).where(sql`${t.sentAt} is null`),
    pgPolicy('control_access', { to: 'retainer_control', using: sql`true`, withCheck: sql`true` }),
  ],
).enableRLS();

/** Created only by successful passkey approval, with the verified address at approval time. */
export const cliWindows = pgTable(
  'cli_windows',
  {
    approvalId: uuid('approval_id')
      .primaryKey()
      .references(() => cliApprovals.id, { onDelete: 'cascade' }),
    recipient: text('recipient').notNull(),
    origin: text('origin').notNull(),
    nextDigestAt: timestamptz('next_digest_at').notNull().default(sql`now()+interval '15 minutes'`),
    summarized: boolean('summarized').notNull().default(false),
  },
  (t) => [
    index('cli_windows_due_idx').on(t.nextDigestAt).where(sql`not ${t.summarized}`),
    pgPolicy('control_access', { to: 'retainer_control', using: sql`true`, withCheck: sql`true` }),
  ],
).enableRLS();

export const cliNotices = pgTable(
  'cli_notices',
  {
    id: id(),
    windowId: uuid('window_id')
      .notNull()
      .references(() => cliWindows.approvalId, { onDelete: 'cascade' }),
    kind: text('kind').notNull(),
    detail: text('detail').notNull(),
    undo: text('undo').notNull(),
    presentation: jsonb('presentation').$type<import('@retainer/shared').CliNoticePresentation>(),
    workspacePath: text('workspace_path'),
    urgent: boolean('urgent').notNull(),
    queued: boolean('queued').notNull().default(false),
    createdAt: createdAt(),
  },
  (t) => [
    index('cli_notices_window_idx').on(t.windowId, t.createdAt),
    pgPolicy('control_access', { to: 'retainer_control', using: sql`true`, withCheck: sql`true` }),
  ],
).enableRLS();

/** A verified passkey change, consumed by the write trigger. */
export const passkeyChangeAuthorizations = pgTable(
  'passkey_change_authorizations',
  {
    id: id(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    kind: text('kind').notNull(),
    credentialId: text('credential_id').notNull(),
    expiresAt: timestamptz('expires_at').notNull(),
  },
  (t) => [
    check('passkey_change_authorizations_kind', sql`${t.kind} in ('insert', 'delete')`),
    unique('passkey_change_authorizations_target_uq').on(t.userId, t.kind, t.credentialId),
  ],
).enableRLS();

/** Sign-in rate limits, shared by every function instance (4.6). */
export const authRateLimits = pgTable('auth_rate_limits', {
  id: id(),
  key: text('key').notNull().unique(),
  count: integer('count').notNull(),
  lastRequest: bigint('last_request', { mode: 'number' }).notNull(),
});

// ---------------------------------------------------------------------------
// OAuth for MCP (accounts spec 4.7): Better Auth's jwt, mcp() and cimd()
// models, written from its table definitions in this schema's style. Like
// the tables above, the runtime role has no access; the API reads signing
// keys and checks access through SECURITY DEFINER functions
// (drizzle/0036_oauth_security.sql).
// ---------------------------------------------------------------------------

/**
 * Signing keys for OAuth access tokens. The private key is encrypted with
 * RETAINER_AUTH_SECRET; the API reads public keys only.
 */
export const jwks = pgTable('jwks', {
  id: id(),
  publicKey: text('public_key').notNull(),
  privateKey: text('private_key').notNull(),
  alg: text('alg'),
  crv: text('crv'),
  createdAt: timestamptz('created_at').notNull(),
  expiresAt: timestamptz('expires_at'),
});

/**
 * Apps that connect over OAuth: from a client metadata document, whose URL
 * is the client ID, or from dynamic registration.
 */
export const oauthClients = pgTable(
  'oauth_clients',
  {
    id: id(),
    clientId: text('client_id').notNull().unique(),
    clientSecret: text('client_secret'),
    clientDiscoveryId: text('client_discovery_id'),
    /** Public native client pre-registered for this workspace's setup prompt. */
    onboardingWorkspaceId: uuid('onboarding_workspace_id').references(
      (): AnyPgColumn => workspaces.id,
      {
        onDelete: 'cascade',
      },
    ),
    disabled: boolean('disabled').default(false),
    skipConsent: boolean('skip_consent'),
    enableEndSession: boolean('enable_end_session'),
    subjectType: text('subject_type'),
    scopes: text('scopes').array(),
    clientCredentialsScopes: text('client_credentials_scopes').array().default([]),
    userId: uuid('user_id').references(() => users.id, { onDelete: 'cascade' }),
    createdAt: timestamptz('created_at'),
    updatedAt: timestamptz('updated_at'),
    name: text('name'),
    uri: text('uri'),
    icon: text('icon'),
    contacts: text('contacts').array(),
    tos: text('tos'),
    policy: text('policy'),
    softwareId: text('software_id'),
    softwareVersion: text('software_version'),
    softwareStatement: text('software_statement'),
    redirectUris: text('redirect_uris').array().notNull(),
    postLogoutRedirectUris: text('post_logout_redirect_uris').array(),
    backchannelLogoutUri: text('backchannel_logout_uri'),
    backchannelLogoutSessionRequired: boolean('backchannel_logout_session_required'),
    tokenEndpointAuthMethod: text('token_endpoint_auth_method'),
    applicationType: text('application_type'),
    jwks: text('jwks'),
    jwksUri: text('jwks_uri'),
    grantTypes: text('grant_types').array(),
    responseTypes: text('response_types').array(),
    requirePKCE: boolean('require_pkce'),
    dpopBoundAccessTokens: boolean('dpop_bound_access_tokens').default(false),
    referenceId: text('reference_id'),
    metadata: jsonb('metadata'),
  },
  (t) => [
    index('oauth_clients_user_idx').on(t.userId),
    index('oauth_clients_onboarding_workspace_idx')
      .on(t.onboardingWorkspaceId)
      .where(sql`${t.onboardingWorkspaceId} is not null`),
  ],
);

/** The protected resources tokens are issued for: Retainer's /mcp. */
export const oauthResources = pgTable('oauth_resources', {
  id: id(),
  identifier: text('identifier').notNull().unique(),
  name: text('name').notNull(),
  accessTokenTtl: integer('access_token_ttl'),
  refreshTokenTtl: integer('refresh_token_ttl'),
  signingAlgorithm: text('signing_algorithm'),
  signingKeyId: text('signing_key_id'),
  allowedScopes: text('allowed_scopes').array(),
  customClaims: jsonb('custom_claims'),
  dpopBoundAccessTokensRequired: boolean('dpop_bound_access_tokens_required').default(false),
  disabled: boolean('disabled').default(false),
  createdAt: timestamptz('created_at'),
  updatedAt: timestamptz('updated_at'),
  policyVersion: integer('policy_version').default(1),
  metadata: jsonb('metadata'),
});

export const oauthClientResources = pgTable(
  'oauth_client_resources',
  {
    id: id(),
    clientId: text('client_id')
      .notNull()
      .references(() => oauthClients.clientId, { onDelete: 'cascade' }),
    resourceId: text('resource_id')
      .notNull()
      .references(() => oauthResources.identifier, { onDelete: 'cascade' }),
    metadata: jsonb('metadata'),
    createdAt: timestamptz('created_at'),
  },
  (t) => [
    unique('oauth_client_resources_uq').on(t.clientId, t.resourceId),
    index('oauth_client_resources_resource_idx').on(t.resourceId),
  ],
);

/**
 * Better Auth's referenceId: the workspace UUID for existing person grants,
 * or a reviewed installation-credential UUID for workspace app grants.
 * Both reference kinds cascade with their owning workspace.
 */
const grantWorkspace = () =>
  uuid('reference_id').references(() => oauthGrantReferences.id, { onDelete: 'cascade' });

/** Rotating refresh tokens, stored hashed. */
export const oauthRefreshTokens = pgTable(
  'oauth_refresh_tokens',
  {
    id: id(),
    token: text('token').notNull().unique(),
    clientId: text('client_id')
      .notNull()
      .references(() => oauthClients.clientId, { onDelete: 'cascade' }),
    sessionId: uuid('session_id').references(() => sessions.id, { onDelete: 'set null' }),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    referenceId: grantWorkspace(),
    authorizationCodeId: text('authorization_code_id'),
    resources: text('resources').array(),
    requestedUserInfoClaims: text('requested_user_info_claims').array(),
    expiresAt: timestamptz('expires_at').notNull(),
    createdAt: timestamptz('created_at').notNull(),
    revoked: timestamptz('revoked'),
    rotatedAt: timestamptz('rotated_at'),
    rotationReplayResponse: text('rotation_replay_response'),
    rotationReplayExpiresAt: timestamptz('rotation_replay_expires_at'),
    authTime: timestamptz('auth_time'),
    confirmation: jsonb('confirmation'),
    scopes: text('scopes').array().notNull(),
  },
  (t) => [
    index('oauth_refresh_tokens_client_idx').on(t.clientId),
    index('oauth_refresh_tokens_session_idx').on(t.sessionId),
    index('oauth_refresh_tokens_user_idx').on(t.userId),
    index('oauth_refresh_tokens_code_idx').on(t.authorizationCodeId),
    // Leads with the reference, for its foreign key; finds when a grant was last used.
    index('oauth_refresh_tokens_grant_idx').on(t.referenceId, t.userId, t.clientId, t.createdAt),
  ],
);

/**
 * Opaque access tokens, which Better Auth issues only without a resource.
 * Tokens for /mcp are JWTs and are not stored.
 */
export const oauthAccessTokens = pgTable(
  'oauth_access_tokens',
  {
    id: id(),
    token: text('token').notNull().unique(),
    clientId: text('client_id')
      .notNull()
      .references(() => oauthClients.clientId, { onDelete: 'cascade' }),
    sessionId: uuid('session_id').references(() => sessions.id, { onDelete: 'set null' }),
    userId: uuid('user_id').references(() => users.id, { onDelete: 'cascade' }),
    referenceId: grantWorkspace(),
    authorizationCodeId: text('authorization_code_id'),
    resources: text('resources').array(),
    requestedUserInfoClaims: text('requested_user_info_claims').array(),
    refreshId: uuid('refresh_id').references(() => oauthRefreshTokens.id, {
      onDelete: 'cascade',
    }),
    expiresAt: timestamptz('expires_at').notNull(),
    createdAt: timestamptz('created_at').notNull(),
    revoked: timestamptz('revoked'),
    confirmation: jsonb('confirmation'),
    scopes: text('scopes').array().notNull(),
  },
  (t) => [
    index('oauth_access_tokens_client_idx').on(t.clientId),
    index('oauth_access_tokens_session_idx').on(t.sessionId),
    index('oauth_access_tokens_user_idx').on(t.userId),
    index('oauth_access_tokens_code_idx').on(t.authorizationCodeId),
    index('oauth_access_tokens_refresh_idx').on(t.refreshId),
    index('oauth_access_tokens_reference_idx').on(t.referenceId),
  ],
);

/**
 * A person's consent for an app in one workspace. A token works only while
 * its consent exists: disconnecting the app deletes it (4.7).
 */
export const oauthConsents = pgTable(
  'oauth_consents',
  {
    id: id(),
    clientId: text('client_id')
      .notNull()
      .references(() => oauthClients.clientId, { onDelete: 'cascade' }),
    userId: uuid('user_id').references(() => users.id, { onDelete: 'cascade' }),
    referenceId: grantWorkspace(),
    resources: text('resources').array(),
    requestedUserInfoClaims: text('requested_user_info_claims').array(),
    scopes: text('scopes').array().notNull(),
    createdAt: timestamptz('created_at').notNull(),
    updatedAt: timestamptz('updated_at').notNull(),
  },
  (t) => [
    // One consent per app, person and workspace; access checks look it up.
    unique('oauth_consents_grant_uq').on(t.clientId, t.userId, t.referenceId),
    index('oauth_consents_user_idx').on(t.userId),
    index('oauth_consents_workspace_idx').on(t.referenceId),
  ],
);

/** Single-use client assertion IDs (private_key_jwt clients). */
export const oauthClientAssertions = pgTable('oauth_client_assertions', {
  id: id(),
  expiresAt: timestamptz('expires_at').notNull(),
});

/** Quotas an organization may use; null means unlimited (4.10). */
export type OrganizationLimits = {
  workspaces?: number;
  members?: number;
  /** Hours of audio transcribed a month across the organization (recording spec §6.2). */
  transcriptionHoursPerMonth?: number;
};

export const organizations = pgTable('organizations', {
  id: id(),
  name: text('name').notNull(),
  limits: jsonb('limits').$type<OrganizationLimits>(),
  createdAt: createdAt(),
});

export const organizationMembers = pgTable(
  'organization_members',
  {
    organizationId: uuid('organization_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    role: text('role').$type<OrganizationRole>().notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ columns: [t.organizationId, t.userId] }),
    index('organization_members_user_idx').on(t.userId),
    check('organization_members_role', sql`${t.role} in ('owner', 'admin', 'member')`),
  ],
);

/**
 * A person's role in one workspace. The composite foreign keys mean a role
 * exists only in a workspace of an organization the person belongs to, and
 * leaving the organization removes it in the same statement.
 */
export const workspaceMembers = pgTable(
  'workspace_members',
  {
    organizationId: uuid('organization_id').notNull(),
    workspaceId: uuid('workspace_id').notNull(),
    userId: uuid('user_id').notNull(),
    role: text('role').$type<WorkspaceRole>().notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ columns: [t.workspaceId, t.userId] }),
    index('workspace_members_user_idx').on(t.userId),
    foreignKey({
      name: 'workspace_members_member_fk',
      columns: [t.organizationId, t.userId],
      foreignColumns: [organizationMembers.organizationId, organizationMembers.userId],
    }).onDelete('cascade'),
    foreignKey({
      name: 'workspace_members_workspace_fk',
      columns: [t.organizationId, t.workspaceId],
      foreignColumns: [workspaces.organizationId, workspaces.id],
    }).onDelete('cascade'),
    check('workspace_members_role', sql`${t.role} in ('viewer', 'editor', 'admin')`),
  ],
);

/**
 * The names of people who left a workspace, for the records that still hold
 * their ID (member-field spec §4.2). No foreign key to `users`: the name
 * outlives the account. A current member takes priority over their row here.
 */
export const workspaceFormerMembers = pgTable(
  'workspace_former_members',
  {
    workspaceId: workspaceId(),
    userId: uuid('user_id').notNull(),
    name: text('name').notNull(),
    leftAt: timestamptz('left_at').notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.workspaceId, t.userId] })],
);

/** A workspace and the role an invitation grants in it. */
export type InvitedWorkspace = { workspaceId: string; role: WorkspaceRole };

export const invitations = pgTable(
  'invitations',
  {
    id: id(),
    organizationId: uuid('organization_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    /** Lowercased; accepting needs a verified address that matches (4.5). */
    email: text('email').notNull(),
    role: text('role').$type<OrganizationRole>().notNull(),
    workspaces: jsonb('workspaces').$type<InvitedWorkspace[]>().notNull().default([]),
    /** SHA-256 of the token in the link. The token itself is never stored. */
    tokenHash: text('token_hash').notNull().unique(),
    invitedBy: uuid('invited_by').references(() => users.id, { onDelete: 'set null' }),
    expiresAt: timestamptz('expires_at').notNull(),
    acceptedAt: timestamptz('accepted_at'),
    revokedAt: timestamptz('revoked_at'),
    createdAt: createdAt(),
  },
  (t) => [
    index('invitations_organization_idx').on(t.organizationId),
    // GET /account looks up the invitations sent to the person's address.
    index('invitations_email_idx').on(t.email),
    check('invitations_role', sql`${t.role} in ('owner', 'admin', 'member')`),
    check('invitations_email_lower', sql`${t.email} = lower(${t.email})`),
  ],
);

export const workspaces = pgTable(
  'workspaces',
  {
    id: id(),
    /**
     * Owns the workspace and its members. Never cascades: an organization is
     * deleted only once it has no workspaces.
     */
    organizationId: uuid('organization_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'restrict' }),
    slug: text('slug').notNull().unique(),
    name: text('name').notNull(),
    /** Set when someone deletes it; a scheduled run removes it 7 days later (4.5). */
    deletionScheduledAt: timestamptz('deletion_scheduled_at'),
    /** Increments on every applied schema change. API/MCP schemas cache on it. */
    schemaVersion: integer('schema_version').notNull().default(0),
    settings: jsonb('settings').$type<WorkspaceSettings>().notNull().default({}),
    /** Templates applied to this workspace, with their versions (3.1). */
    templates: jsonb('templates').$type<AppliedTemplate[]>().notNull().default([]),
    workspaceBindings: jsonb('workspace_bindings').$type<WorkspaceBindingsInput>(),
    /** First applied workspace binding declaration. */
    initializedAt: timestamp('initialized_at', { withTimezone: true }),
    /**
     * Digest of the internal definitions and protection rules
     * the workspace was last fully upgraded to (3). Null until the first
     * upgrade run; a mismatch makes the next run plan an upgrade.
     */
    definitionsDigest: text('definitions_digest'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [unique('workspaces_organization_id_uq').on(t.organizationId, t.id)],
);

export const API_KEY_SCOPES = ['read', 'write', 'schema:write', 'admin'] as const;
export type ApiKeyScope = (typeof API_KEY_SCOPES)[number];

/**
 * The runtime role has no access to this table; it reads keys only through
 * the SECURITY DEFINER function `retainer_lookup_api_key`.
 */
export const apiKeys = pgTable(
  'api_keys',
  {
    id: id(),
    workspaceId: workspaceId(),
    name: text('name').notNull(),
    /** First characters of the key, shown in listings. */
    prefix: text('prefix').notNull(),
    /** SHA-256 of the full key. The key itself is never stored. */
    hash: text('hash').notNull().unique(),
    scopes: text('scopes').array().$type<ApiKeyScope[]>().notNull(),
    /** The actor every write made with this key is attributed to. */
    actor: jsonb('actor').$type<Actor>().notNull(),
    /** The person who created it in the web app; null for CLI keys. */
    createdByUser: uuid('created_by_user').references(() => users.id, { onDelete: 'set null' }),
    /**
     * The person this agent works for (personal memory spec 4.3): its
     * `me` is their personal memory. Set only to the person who creates the
     * key in the web app; never by the CLI.
     */
    actsForUser: uuid('acts_for_user').references(() => users.id, { onDelete: 'cascade' }),
    createdAt: createdAt(),
    lastUsedAt: timestamp('last_used_at', { withTimezone: true }),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
  },
  (t) => [
    index('api_keys_workspace_idx').on(t.workspaceId),
    // Keys that work for a person, to revoke when they leave and to delete with them.
    index('api_keys_acts_for_idx')
      .on(t.actsForUser, t.workspaceId)
      .where(sql`${t.actsForUser} is not null`),
  ],
);

// ---------------------------------------------------------------------------
// Schema (metadata)
// ---------------------------------------------------------------------------

export const objectTypes = pgTable(
  'object_types',
  {
    id: id(),
    workspaceId: workspaceId(),
    /** Same in every workspace for standard objects. */
    universalId: uuid('universal_id').notNull(),
    owner: text('owner').$type<SchemaOwner>().notNull(),
    status: text('status').$type<SchemaStatus>().notNull(),
    nameSingular: text('name_singular').notNull(),
    namePlural: text('name_plural').notNull(),
    labelSingular: text('label_singular').notNull(),
    labelPlural: text('label_plural').notNull(),
    description: text('description'),
    /** The field shown when a record is referenced (usually its name). */
    labelFieldId: uuid('label_field_id'),
    /** Ordered field universal IDs for the entity header. */
    summaryFieldIds: uuid('summary_field_ids').array().notNull().default([]),
    calendar: jsonb('calendar'),
    /** Server code depends on the object; set by the schema engine only (1.1). */
    isProtected: boolean('is_protected').notNull().default(false),
    /**
     * `entity` (a thing tracked) or `event` (something that happened, with a
     * time, a source identity and links). Fixed when the object is created.
     */
    class: text('class').$type<ObjectClass>().notNull().default('entity'),
    createdBy: jsonb('created_by').$type<Actor>().notNull(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    unique('object_types_workspace_id_uq').on(t.workspaceId, t.id),
    uniqueIndex('object_types_universal_uq').on(t.workspaceId, t.universalId),
    uniqueIndex('object_types_singular_uq')
      .on(t.workspaceId, t.nameSingular)
      .where(sql`${t.status} = 'active'`),
    uniqueIndex('object_types_plural_uq')
      .on(t.workspaceId, t.namePlural)
      .where(sql`${t.status} = 'active'`),
    check('object_types_class', sql`${t.class} in ('entity', 'event', 'calendar')`),
  ],
);

export const fields = pgTable(
  'fields',
  {
    id: id(),
    workspaceId: workspaceId(),
    objectTypeId: uuid('object_type_id').notNull(),
    universalId: uuid('universal_id').notNull(),
    /**
     * Short permanent key used in `records.data`. Never changes and is never
     * reused, so renaming a field (changing `name`) never rewrites data.
     */
    key: text('key').notNull(),
    name: text('name').notNull(),
    label: text('label').notNull(),
    description: text('description'),
    type: text('type').$type<FieldType>().notNull(),
    settings: jsonb('settings').$type<FieldSettings>().notNull().default({}),
    isNullable: boolean('is_nullable').notNull().default(true),
    isUnique: boolean('is_unique').notNull().default(false),
    isFilterable: boolean('is_filterable').notNull().default(false),
    isSearchable: boolean('is_searchable').notNull().default(false),
    /** Server code depends on the field; set by the schema engine only (1.1). */
    isProtected: boolean('is_protected').notNull().default(false),
    /** An event type's core field (`title` or `summary`); set by the schema engine only. */
    coreRole: text('core_role').$type<CoreRole>(),
    owner: text('owner').$type<SchemaOwner>().notNull(),
    status: text('status').$type<SchemaStatus>().notNull(),
    createdBy: jsonb('created_by').$type<Actor>().notNull(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    unique('fields_workspace_id_uq').on(t.workspaceId, t.id),
    tenantFk(
      'fields_object_type_fk',
      [t.workspaceId, t.objectTypeId],
      [objectTypes.workspaceId, objectTypes.id],
    ),
    uniqueIndex('fields_universal_uq').on(t.workspaceId, t.universalId),
    uniqueIndex('fields_key_uq').on(t.objectTypeId, t.key),
    uniqueIndex('fields_name_uq').on(t.objectTypeId, t.name).where(sql`${t.status} = 'active'`),
    uniqueIndex('fields_core_role_uq')
      .on(t.objectTypeId, t.coreRole)
      .where(sql`${t.coreRole} is not null and ${t.status} = 'active'`),
    check('fields_core_role', sql`${t.coreRole} is null or ${t.coreRole} in ('title', 'summary')`),
  ],
);

export { SCHEMA_CHANGE_STATUSES, type SchemaChangeStatus } from '@retainer/shared';

export const schemaChanges = pgTable(
  'schema_changes',
  {
    id: id(),
    workspaceId: workspaceId(),
    status: text('status').$type<SchemaChangeStatus>().notNull(),
    /** The operations as requested; approval re-runs the engine on these. */
    request: jsonb('request').$type<unknown[]>().notNull(),
    workspaceBindings: jsonb('workspace_bindings').$type<WorkspaceBindingsInput>(),
    workspaceBindingsReview: jsonb('workspace_bindings_review').$type<WorkspaceBindingsReview>(),
    issues: jsonb('issues').$type<SchemaIssue[]>(),
    /** The operations produced by the schema engine's diff. */
    operations: jsonb('operations').$type<unknown[]>().notNull(),
    /** True when any operation is destructive (rename, delete, required…). */
    isDestructive: boolean('is_destructive').notNull(),
    reason: text('reason'),
    template: jsonb('template').$type<Pick<AppliedTemplate, 'name' | 'version'>>(),
    requestedBy: jsonb('requested_by').$type<Actor>().notNull(),
    decidedBy: jsonb('decided_by').$type<Actor>(),
    /** `schema_version` after this change was applied. */
    appliedVersion: integer('applied_version'),
    error: text('error'),
    createdAt: createdAt(),
    decidedAt: timestamp('decided_at', { withTimezone: true }),
  },
  (t) => [index('schema_changes_workspace_status_idx').on(t.workspaceId, t.status, t.createdAt)],
);

// ---------------------------------------------------------------------------
// Records
// ---------------------------------------------------------------------------

// Job requests set these transaction-local values from their admitted run.
// Normal credentials and internal workspace work leave the fence disabled.
// A scalar subquery lets Postgres parse the transaction's ID list once per query.
const jobFenceIds = sql`(select string_to_array(current_setting('app.job_fence_ids', true), ',')::uuid[])::uuid[]`;
const jobFencePolicy = (condition: ReturnType<typeof sql>) => {
  const rule = sql`coalesce(current_setting('app.job_fence_active', true), '') <> '1' or (${condition})`;
  return pgPolicy('job_family_fence', {
    as: 'restrictive',
    for: 'all',
    to: 'retainer_app',
    using: rule,
    withCheck: rule,
  });
};
const jobFenceRecord = (column: AnyPgColumn) =>
  jobFencePolicy(sql`${column} = any(${jobFenceIds})`);

export const records = pgTable(
  'records',
  {
    id: id(),
    workspaceId: workspaceId(),
    objectTypeId: uuid('object_type_id').notNull(),
    /**
     * Field values keyed by `fields.key`. A cache computed from
     * `field_assertions`; it can always be rebuilt from them.
     */
    data: jsonb('data').$type<Record<string, unknown>>().notNull().default({}),
    /** Server-computed search text (5.1); not a generated column. */
    search: tsvector('search'),
    /** The label field as plain text, for display and fuzzy lookup (5.1). */
    label: text('label'),
    /** Set when this record was merged into another (4.2). */
    mergedIntoId: uuid('merged_into_id'),
    createdBy: jsonb('created_by').$type<Actor>().notNull(),
    updatedBy: jsonb('updated_by').$type<Actor>().notNull(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    deletedAt: deletedAt(),
    /**
     * The person a personal profile and its facts are private to
     * (personal memory spec 4.2); null for every shared record. Deleting the
     * person deletes them.
     */
    privateToUser: uuid('private_to_user').references(() => users.id, { onDelete: 'cascade' }),
  },
  (t) => [
    jobFenceRecord(t.id),
    unique('records_workspace_id_uq').on(t.workspaceId, t.id),
    tenantFk(
      'records_object_type_fk',
      [t.workspaceId, t.objectTypeId],
      [objectTypes.workspaceId, objectTypes.id],
    ),
    index('records_workspace_object_idx').on(t.workspaceId, t.objectTypeId, t.createdAt),
    index('records_data_gin').using(
      'gin',
      t.workspaceId,
      t.objectTypeId,
      t.data.op('jsonb_path_ops'),
    ),
    index('records_search_gin').using('gin', t.workspaceId, t.search),
    index('records_label_trgm').using('gin', t.workspaceId, t.label.op('gin_trgm_ops')),
    // Search text waiting to be rebuilt on boot (5.1); empty once rebuilt.
    index('records_search_stale_idx')
      .on(t.workspaceId, t.id)
      .where(sql`${t.search} is null and ${t.mergedIntoId} is null`),
    // Deleting a record clears merged_into_id on whatever was merged into it.
    // Without this, each deleted record scans its workspace's records: purging
    // a workspace of 360,000 records ran past the control function's 300
    // seconds, and takes 16 with this and the two indexes on facts below.
    index('records_merged_into_idx').on(t.mergedIntoId).where(sql`${t.mergedIntoId} is not null`),
    // A person's profile and private notes, to find and delete them, and
    // for deleting the person.
    index('records_private_idx')
      .on(t.privateToUser, t.workspaceId, t.objectTypeId)
      .where(sql`${t.privateToUser} is not null`),
  ],
);

/** Relations between records, one row per edge, derived from assertions. */
export const recordLinks = pgTable(
  'record_links',
  {
    id: id(),
    workspaceId: workspaceId(),
    /** The owning (many_to_one or many_to_many) relation field this edge belongs to. */
    fieldId: uuid('field_id').notNull(),
    sourceRecordId: uuid('source_record_id').notNull(),
    targetRecordId: uuid('target_record_id').notNull(),
    /**
     * Whether the field holds a set (many_to_many). Derived from the field by
     * a trigger, never trusted from the writer, so the partial unique index
     * below enforces one target per single-record field (5.3).
     */
    isCollection: boolean('is_collection').notNull().default(false),
    createdBy: jsonb('created_by').$type<Actor>().notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    jobFencePolicy(
      sql`${t.sourceRecordId} = any(${jobFenceIds}) and ${t.targetRecordId} = any(${jobFenceIds})`,
    ),
    tenantFk('record_links_field_fk', [t.workspaceId, t.fieldId], [fields.workspaceId, fields.id]),
    tenantFk(
      'record_links_source_fk',
      [t.workspaceId, t.sourceRecordId],
      [records.workspaceId, records.id],
    ),
    tenantFk(
      'record_links_target_fk',
      [t.workspaceId, t.targetRecordId],
      [records.workspaceId, records.id],
    ),
    uniqueIndex('record_links_edge_uq').on(
      t.workspaceId,
      t.sourceRecordId,
      t.fieldId,
      t.targetRecordId,
    ),
    uniqueIndex('record_links_single_target_uq')
      .on(t.sourceRecordId, t.fieldId)
      .where(sql`not ${t.isCollection}`),
    // Incoming edges by target and field, covering the source, so a record's
    // rolled-up history finds its sources from the index alone (7.2).
    index('record_links_target_idx').on(
      t.workspaceId,
      t.targetRecordId,
      t.fieldId,
      t.sourceRecordId,
    ),
  ],
);

export const IDENTIFIER_KINDS = ['email', 'phone', 'domain', 'value', 'linkedin'] as const;
export type IdentifierKind = (typeof IDENTIFIER_KINDS)[number];

/**
 * Normalized identifiers pointing at a record (1.2): every email, phone and
 * website domain, plus the value of every `is_unique` field. A claim row
 * enforces uniqueness through one partial index, with no per-field DDL.
 */
export const recordIdentifiers = pgTable(
  'record_identifiers',
  {
    id: id(),
    workspaceId: workspaceId(),
    recordId: uuid('record_id').notNull(),
    fieldId: uuid('field_id').notNull(),
    kind: text('kind').$type<IdentifierKind>().notNull(),
    /**
     * Canonical value: lowercased email, E.164 phone, host, LinkedIn profile
     * slug (an opaque member ID in its exact case, else a lowercase handle),
     * or JSON text.
     */
    value: text('value').notNull(),
    /** True when the field is unique; claims are what the unique index covers. */
    isClaim: boolean('is_claim').notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    jobFenceRecord(t.recordId),
    tenantFk(
      'record_identifiers_record_fk',
      [t.workspaceId, t.recordId],
      [records.workspaceId, records.id],
    ),
    tenantFk(
      'record_identifiers_field_fk',
      [t.workspaceId, t.fieldId],
      [fields.workspaceId, fields.id],
    ),
    uniqueIndex('record_identifiers_claim_uq')
      .on(t.workspaceId, t.fieldId, t.value)
      .where(sql`${t.isClaim}`),
    index('record_identifiers_lookup_idx').on(t.workspaceId, t.kind, t.value),
    // The end of a phone number, which finds it however it was written.
    index('record_identifiers_phone_end_idx')
      .on(t.workspaceId, sql`right(${t.value}, 7)`)
      .where(sql`${t.kind} = 'phone'`),
    index('record_identifiers_record_idx').on(t.recordId, t.fieldId),
  ],
);

// ---------------------------------------------------------------------------
// Memory
// ---------------------------------------------------------------------------

/**
 * The built-in columns of an event record (1.3): when it happened and the
 * source identity it was logged under. One row per event record, written in
 * the transaction that creates the record and never changed afterwards,
 * except that erasure clears a raw identity (2.1). A deferred trigger
 * (0015_events_security.sql) makes every event-class record have exactly
 * one, and only event-class records any.
 */
export const eventRecords = pgTable(
  'event_records',
  {
    workspaceId: workspaceId(),
    recordId: uuid('record_id').notNull(),
    occurredAt: timestamp('occurred_at', { withTimezone: true }).notNull(),
    /** Where it came from, e.g. "gmail", "zoom", "whatsapp", "api". Null only where `forget` cleared it before its removal. */
    channel: text('channel'),
    /** The source system's ID. Makes logging the same item twice a no-op. */
    externalId: text('external_id'),
    createdAt: createdAt(),
    /**
     * The person this row is private to (personal memory spec 4.2), or null
     * for a shared row. Set by the server, never by a client; a restrictive
     * row-level security policy hides it from everyone else.
     */
    privateToUser: uuid('private_to_user'),
  },
  (t) => [
    jobFenceRecord(t.recordId),
    primaryKey({ name: 'event_records_pk', columns: [t.recordId] }),
    unique('event_records_workspace_record_uq').on(t.workspaceId, t.recordId),
    tenantFk(
      'event_records_record_fk',
      [t.workspaceId, t.recordId],
      [records.workspaceId, records.id],
    ),
    // Deleted events keep their row, so their identity stays reserved (6.1).
    uniqueIndex('event_records_external_uq')
      .on(t.workspaceId, t.channel, t.externalId)
      .where(sql`${t.externalId} is not null`),
    index('event_records_workspace_time_idx').on(t.workspaceId, t.occurredAt, t.recordId),
    // An event's time by ID without reading the row: the per-source merge of
    // a record's history reads it once per attached event (7.2).
    index('event_records_record_time_idx').on(t.recordId, t.occurredAt),
  ],
);

/**
 * Why a participant was not matched to a record (4.1, 6.2). `ambiguous`:
 * the handle is claimed by more than one live record (1.2).
 */
export const UNMATCHED_REASONS = ['no_match', 'phone_only', 'deleted_record', 'ambiguous'] as const;
export type UnmatchedReason = (typeof UNMATCHED_REASONS)[number];

/**
 * How a row links its record to the event (1.3). `participant`: who took
 * part. `about`: a record the event concerns, such as the company or
 * project of a meeting; it carries only `record_id`.
 */
export const EVENT_LINKS = ['participant', 'about'] as const;
export type EventLink = (typeof EVENT_LINKS)[number];

export const eventLinks = pgTable(
  'event_links',
  {
    id: id(),
    workspaceId: workspaceId(),
    eventId: uuid('event_id').notNull(),
    /** The link's place in the logged list, so reads keep the agent's order. */
    position: integer('position').notNull(),
    /** Normalized email address or E.164 phone number. */
    handle: text('handle'),
    /** The agent's own word for the part they played, e.g. "customer" or "from". */
    role: text('role'),
    response: text('response'),
    /** Set once the participant is matched to a record. FK in 0015_events_security. */
    recordId: uuid('record_id'),
    /** Set when `record_id` is null: why the participant stayed unresolved. */
    unmatchedReason: text('unmatched_reason').$type<UnmatchedReason>(),
    link: text('link').$type<EventLink>().notNull(),
    /**
     * What someone here added this link as. Null on an imported event's link
     * only its source sent, which the source's next version decides about.
     */
    addedAs: text('added_as').$type<EventLink>(),
    /** Someone named this participant's record, so no match by address replaces it. */
    recordNamed: boolean('record_named').notNull().default(false),
    /**
     * The person this row is private to (personal memory spec 4.2), or null
     * for a shared row. Set by the server, never by a client; a restrictive
     * row-level security policy hides it from everyone else.
     */
    privateToUser: uuid('private_to_user'),
  },
  (t) => [
    jobFenceRecord(t.eventId),
    tenantFk('event_links_event_fk', [t.workspaceId, t.eventId], [records.workspaceId, records.id]),
    index('event_links_event_idx').on(t.eventId, t.position),
    index('event_links_record_idx').on(t.workspaceId, t.recordId, t.link),
    index('event_links_unmatched_handle_idx')
      .on(t.workspaceId, t.handle)
      .where(
        sql`${t.link} = 'participant' and ${t.recordId} is null and ${t.unmatchedReason} = 'no_match'`,
      ),
    index('event_links_deleted_record_idx')
      .on(t.workspaceId)
      .where(sql`${t.unmatchedReason} = 'deleted_record'`),
    check(
      'event_links_unmatched_reason',
      sql`${t.unmatchedReason} in ('no_match', 'phone_only', 'deleted_record', 'ambiguous')`,
    ),
    check(
      'event_links_response',
      sql`${t.response} is null or (${t.link} = 'participant' and ${t.response} in ('accepted', 'declined', 'tentative', 'needs_action'))`,
    ),
    check('event_links_link', sql`${t.link} in ('participant', 'about')`),
    // An about row is only a record link. Its record_id is not required here:
    // the record FK sets it null when a workspace is deleted.
    check(
      'event_links_about_shape',
      sql`${t.link} = 'participant' or (${t.handle} is null and ${t.role} is null and ${t.unmatchedReason} is null)`,
    ),
  ],
);

/**
 * `retracted`: the source event was deleted, or an operator released a deleted
 * record's unique values, so the assertion no longer counts and can never
 * win again (rules 2.1, 2.4).
 */
export const ASSERTION_STATUSES = [
  'active',
  'superseded',
  'pending_review',
  'rejected',
  'retracted',
] as const;
export type AssertionStatus = (typeof ASSERTION_STATUSES)[number];

/**
 * Why an assertion waits for review (rule 2.3). `unique_conflict`: a
 * recomputation would have restored a value another record now claims.
 */
export type ReviewReason = 'outranked' | 'low_confidence' | 'unique_conflict';

/** A claimed value for one field of one record. `records.data` is derived from these. */
export const fieldAssertions = pgTable(
  'field_assertions',
  {
    id: id(),
    workspaceId: workspaceId(),
    recordId: uuid('record_id').notNull(),
    fieldId: uuid('field_id').notNull(),
    value: jsonb('value').$type<unknown>(),
    actor: jsonb('actor').$type<Actor>().notNull(),
    /** The event record cited as the source. FK in 0015_events_security (sets only this column to null). */
    sourceRecordId: uuid('source_record_id'),
    /** Written by `log_event` as the event's own initial values (6.2). */
    isInitial: boolean('is_initial').notNull().default(false),
    /** 0..1. People and integrations write 1. */
    confidence: real('confidence').notNull().default(1),
    status: text('status').$type<AssertionStatus>().notNull(),
    reviewReason: text('review_reason').$type<ReviewReason>(),
    /**
     * When the claim was true at the source: the cited event's `occurred_at`,
     * or server time for direct writes. Decides ties within a precedence.
     */
    observedAt: timestamp('observed_at', { withTimezone: true }).notNull(),
    reviewedBy: jsonb('reviewed_by').$type<Actor>(),
    reviewedAt: timestamp('reviewed_at', { withTimezone: true }),
    createdAt: createdAt(),
    /** Transaction time groups a human feed entry without changing assertion ranking.
     * Null on assertions written before the Home feed was introduced. */
    writeAt: timestamp('write_at', { withTimezone: true }),
    /**
     * The person this row is private to (personal memory spec 4.2), or null
     * for a shared row. Set by the server, never by a client; a restrictive
     * row-level security policy hides it from everyone else.
     */
    privateToUser: uuid('private_to_user'),
  },
  (t) => [
    jobFencePolicy(sql`${t.recordId} = any(${jobFenceIds}) and (
      not exists (select 1 from fields where fields.id = ${t.fieldId} and fields.type = 'relation')
      or not exists (
        select 1 from jsonb_array_elements_text(case when jsonb_typeof(${t.value}) = 'array'
          then ${t.value} else jsonb_build_array(${t.value}) end) as target(id)
        where target.id is not null and not (target.id = any((select string_to_array(current_setting('app.job_fence_ids', true), ','))::text[]))
      )
    )`),
    unique('field_assertions_ws_id_uq').on(t.workspaceId, t.id),
    tenantFk(
      'field_assertions_record_fk',
      [t.workspaceId, t.recordId],
      [records.workspaceId, records.id],
    ),
    tenantFk(
      'field_assertions_field_fk',
      [t.workspaceId, t.fieldId],
      [fields.workspaceId, fields.id],
    ),
    index('field_assertions_record_field_idx').on(t.recordId, t.fieldId, t.status),
    // Relation claims by target, for merges (4.2).
    index('field_assertions_field_idx').on(t.workspaceId, t.fieldId),
    index('field_assertions_source_idx')
      .on(t.sourceRecordId)
      .where(sql`${t.sourceRecordId} is not null`),
    index('field_assertions_initial_idx').on(t.recordId, t.fieldId).where(sql`${t.isInitial}`),
    index('field_assertions_feed_idx')
      .on(t.workspaceId, t.writeAt, t.recordId)
      .where(sql`${t.writeAt} is not null`),
    index('field_assertions_review_idx')
      .on(t.workspaceId, t.createdAt)
      .where(sql`${t.status} = 'pending_review'`),
  ],
);

/** A plain-language claim about a record. Superseded, never silently deleted. */
export const facts = pgTable(
  'facts',
  {
    id: id(),
    workspaceId: workspaceId(),
    recordId: uuid('record_id').notNull(),
    content: text('content').notNull(),
    kind: text('kind').$type<'stated' | 'inferred'>().notNull(),
    confidence: real('confidence').notNull().default(1),
    /** When the fact became true in the world; set from the source (rule 2.6). */
    validFrom: timestamp('valid_from', { withTimezone: true }).notNull(),
    validTo: timestamp('valid_to', { withTimezone: true }),
    /** FK in 0001_security (sets only this column to null). */
    supersededBy: uuid('superseded_by'),
    /**
     * When `remember` replaced this fact with `supersedes` (personal memory
     * spec 4.9). Permanent: erasing the replacement may clear
     * `superseded_by`, never this, so the fact never becomes current again.
     */
    replacedAt: timestamp('replaced_at', { withTimezone: true }),
    /** Server-computed from content (5.1). */
    search: tsvector('search'),
    actor: jsonb('actor').$type<Actor>().notNull(),
    createdAt: createdAt(),
    deletedAt: deletedAt(),
    /**
     * The person this row is private to (personal memory spec 4.2), or null
     * for a shared row. Set by the server, never by a client; a restrictive
     * row-level security policy hides it from everyone else.
     */
    privateToUser: uuid('private_to_user'),
  },
  (t) => [
    jobFenceRecord(t.recordId),
    unique('facts_workspace_id_uq').on(t.workspaceId, t.id),
    tenantFk('facts_record_fk', [t.workspaceId, t.recordId], [records.workspaceId, records.id]),
    // Every fact of a record, for merges and record deletion (4.2, 2.1).
    index('facts_record_idx').on(t.recordId),
    index('facts_record_current_idx')
      .on(t.recordId, t.validFrom)
      .where(sql`${t.validTo} is null and ${t.deletedAt} is null`),
    index('facts_search_gin').using('gin', t.workspaceId, t.search),
    // Deleting a fact clears superseded_by on the facts it replaced; see
    // records_merged_into_idx.
    index('facts_superseded_by_idx').on(t.supersededBy).where(sql`${t.supersededBy} is not null`),
  ],
);

/** What a fact rests on: an event record (optionally a quote) or other facts. */
export const factSources = pgTable(
  'fact_sources',
  {
    id: id(),
    workspaceId: workspaceId(),
    factId: uuid('fact_id').notNull(),
    /** The event record cited. FK in 0015_events_security (sets only this column to null). */
    sourceRecordId: uuid('source_record_id'),
    premiseFactId: uuid('premise_fact_id'),
    quote: text('quote'),
    /**
     * The person this row is private to (personal memory spec 4.2), or null
     * for a shared row. Set by the server, never by a client; a restrictive
     * row-level security policy hides it from everyone else.
     */
    privateToUser: uuid('private_to_user'),
  },
  (t) => [
    jobFencePolicy(
      sql`exists (select 1 from facts where facts.id = ${t.factId}) and (${t.sourceRecordId} is null or ${t.sourceRecordId} = any(${jobFenceIds})) and (${t.premiseFactId} is null or exists (select 1 from facts where facts.id = ${t.premiseFactId}))`,
    ),
    tenantFk('fact_sources_fact_fk', [t.workspaceId, t.factId], [facts.workspaceId, facts.id]),
    tenantFk(
      'fact_sources_premise_fk',
      [t.workspaceId, t.premiseFactId],
      [facts.workspaceId, facts.id],
    ),
    index('fact_sources_fact_idx').on(t.factId),
    index('fact_sources_source_idx').on(t.sourceRecordId),
    // Deleting a fact removes the sources that cite it as a premise.
    index('fact_sources_premise_idx')
      .on(t.premiseFactId)
      .where(sql`${t.premiseFactId} is not null`),
  ],
);

/**
 * What people tell each other about a record (1.3): plain text, outside the
 * evidence model. Nothing cites a comment and no value derives from one.
 * Follows its record through merges.
 */
export const comments = pgTable(
  'comments',
  {
    id: id(),
    workspaceId: workspaceId(),
    recordId: uuid('record_id').notNull(),
    body: text('body').notNull(),
    /** From the API key, never the payload. Only `user` actors write comments. */
    author: jsonb('author').$type<Actor>().notNull(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    /** Null until the body changes. */
    editedAt: timestamp('edited_at', { withTimezone: true }),
    deletedAt: deletedAt(),
    /** The author, or an admin. */
    deletedBy: jsonb('deleted_by').$type<Actor>(),
  },
  (t) => [
    tenantFk('comments_record_fk', [t.workspaceId, t.recordId], [records.workspaceId, records.id]),
    // Every comment of a record, for merges.
    index('comments_record_idx').on(t.recordId),
    // A record's live comments, newest first, and its total.
    index('comments_record_live_idx')
      .on(t.recordId, t.createdAt, t.id)
      .where(sql`${t.deletedAt} is null`),
    check('comments_body_length', sql`char_length(${t.body}) between 1 and 10000`),
  ],
);

/** Suggested merges of duplicate records; a `user` actor decides (4.2). */
export const mergeSuggestions = pgTable(
  'merge_suggestions',
  {
    id: id(),
    workspaceId: workspaceId(),
    /** The pair is stored in sorted order, so each pair has one row. */
    recordAId: uuid('record_a_id').notNull(),
    recordBId: uuid('record_b_id').notNull(),
    reason: text('reason').notNull(),
    status: text('status').$type<'pending' | 'accepted' | 'dismissed'>().notNull(),
    decidedBy: jsonb('decided_by').$type<Actor>(),
    createdAt: createdAt(),
    decidedAt: timestamp('decided_at', { withTimezone: true }),
  },
  (t) => [
    tenantFk(
      'merge_suggestions_record_a_fk',
      [t.workspaceId, t.recordAId],
      [records.workspaceId, records.id],
    ),
    tenantFk(
      'merge_suggestions_record_b_fk',
      [t.workspaceId, t.recordBId],
      [records.workspaceId, records.id],
    ),
    uniqueIndex('merge_suggestions_pair_uq').on(t.workspaceId, t.recordAId, t.recordBId),
    // The pair index covers record_a; this one covers record_b (4.2).
    index('merge_suggestions_record_b_idx').on(t.workspaceId, t.recordBId),
    index('merge_suggestions_pending_idx')
      .on(t.workspaceId, t.createdAt)
      .where(sql`${t.status} = 'pending'`),
    check('merge_suggestions_sorted_pair', sql`${t.recordAId} < ${t.recordBId}`),
  ],
);

// ---------------------------------------------------------------------------
// Views (1.4)
// ---------------------------------------------------------------------------

/**
 * A view's settings as stored: every field is named by `fields.key`
 * (rule 1.4.1). The API translates to and from field names.
 */
export type StoredViewConfig = {
  issues?: string[];
  search?: string;
  granularity?: 'day' | 'week' | 'month' | 'quarter' | 'year';
  groupOrder?: 'default' | 'asc' | 'desc';
  hideEmptyGroups?: boolean;
  filter?: Record<string, unknown>;
  sort?: { field: string; direction: 'asc' | 'desc' }[];
  columns?: {
    order: string[];
    widths?: Record<string, number>;
    aggregates?: Record<string, string>;
  };
  groupBy?: string;
  hiddenGroups?: (string | null)[];
  groupAggregate?: { field: string; op: string };
  dateField?: string;
};

/** Saved ways of looking at one object's records: display settings, not data (1.4). */
export const views = pgTable(
  'views',
  {
    id: id(),
    workspaceId: workspaceId(),
    objectTypeId: uuid('object_type_id').notNull(),
    name: text('name').notNull(),
    description: text('description'),
    kind: text('kind').$type<'table' | 'board' | 'calendar'>().notNull(),
    visibility: text('visibility').$type<'workspace' | 'private'>().notNull(),
    /** Order in the object's list of views; fractional, so one move is one update. */
    position: doublePrecision('position').notNull().default(0),
    config: jsonb('config').$type<StoredViewConfig>().notNull().default({}),
    /** A private view belongs to this actor alone. */
    createdBy: jsonb('created_by').$type<Actor>().notNull(),
    updatedBy: jsonb('updated_by').$type<Actor>().notNull(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    tenantFk(
      'views_object_type_fk',
      [t.workspaceId, t.objectTypeId],
      [objectTypes.workspaceId, objectTypes.id],
    ),
    index('views_object_idx').on(t.workspaceId, t.objectTypeId, t.position),
    check('views_kind', sql`${t.kind} in ('table', 'board', 'calendar')`),
    check('views_visibility', sql`${t.visibility} in ('workspace', 'private')`),
  ],
);

/** Caller idempotency keys for create-style writes (6.2). */
export const idempotencyKeys = pgTable(
  'idempotency_keys',
  {
    id: id(),
    workspaceId: workspaceId(),
    operation: text('operation').notNull(),
    /**
     * Whose retries the key covers (personal memory spec 4.2): the person
     * behind the credential, or `NO_PERSON_SCOPE` for one with none. Two
     * people reusing one key get independent claims.
     */
    personScope: uuid('person_scope')
      .notNull()
      .default(sql`'00000000-0000-0000-0000-000000000000'`),
    key: text('key').notNull(),
    requestHash: text('request_hash').notNull(),
    /** The original response, stored in the same transaction as the write. */
    result: jsonb('result').$type<unknown>(),
    createdAt: createdAt(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    /**
     * Set when the stored response reads or changes private facts (personal
     * memory spec 4.2), so only that person can replay it. Deleting the
     * person deletes it.
     */
    privateToUser: uuid('private_to_user').references(() => users.id, { onDelete: 'cascade' }),
  },
  (t) => [
    uniqueIndex('idempotency_keys_uq').on(t.workspaceId, t.operation, t.personScope, t.key),
    // A person's private responses, to clear them and to delete the person.
    index('idempotency_keys_private_idx')
      .on(t.privateToUser, t.workspaceId)
      .where(sql`${t.privateToUser} is not null`),
    index('idempotency_keys_expiry_idx').on(t.expiresAt),
  ],
);

/**
 * Events moved from one event type to another (1.3): who moved which
 * events, and how their fields mapped. IDs and field names only, never
 * values. Only ever added to.
 */
export const eventMoves = pgTable(
  'event_moves',
  {
    id: id(),
    workspaceId: workspaceId(),
    actor: jsonb('actor').$type<Actor>().notNull(),
    fromObjectTypeId: uuid('from_object_type_id').notNull(),
    toObjectTypeId: uuid('to_object_type_id').notNull(),
    eventIds: uuid('event_ids').array().notNull(),
    /** The field mapping, dropped fields and defaults, by field ID and name. */
    fields: jsonb('fields').$type<Record<string, unknown>>().notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    tenantFk(
      'event_moves_from_object_type_fk',
      [t.workspaceId, t.fromObjectTypeId],
      [objectTypes.workspaceId, objectTypes.id],
    ),
    tenantFk(
      'event_moves_to_object_type_fk',
      [t.workspaceId, t.toObjectTypeId],
      [objectTypes.workspaceId, objectTypes.id],
    ),
    index('event_moves_workspace_idx').on(t.workspaceId, t.createdAt),
  ],
);

/**
 * The consolidator's last run per workspace (4.2). Workers take turns
 * through an advisory lock. `compared_until` is how far records have been
 * compared for merge suggestions, so a later run probes only newer changes.
 */
export const consolidatorRuns = pgTable('consolidator_runs', {
  workspaceId: uuid('workspace_id')
    .primaryKey()
    .references(() => workspaces.id, { onDelete: 'cascade' }),
  startedAt: timestamp('started_at', { withTimezone: true }).notNull(),
  comparedUntil: timestamp('compared_until', { withTimezone: true }).notNull(),
  /** Counts from the last run: superseded facts, new suggestions. */
  stats: jsonb('stats').$type<Record<string, number>>().notNull().default({}),
});

/**
 * Requests each workspace made in the current window, for its rate limit
 * (accounts spec 4.8). One row per workspace, overwritten as windows pass.
 * Unlogged (drizzle/0033_rate_limits_security.sql): it writes no WAL, and a
 * crash only forgets the current window's counts.
 */
export const workspaceRequestCounts = pgTable('workspace_request_counts', {
  workspaceId: uuid('workspace_id')
    .primaryKey()
    .references(() => workspaces.id, { onDelete: 'cascade' }),
  windowStart: timestamptz('window_start').notNull(),
  count: integer('count').notNull(),
});

// Release-owned extension installations and admitted runtime generations.
export const extensionInstallations = pgTable(
  'extension_installations',
  {
    id: id(),
    workspaceId: workspaceId(),
    registrationId: uuid('registration_id').notNull(),
    version: text('version').notNull(),
    releaseDigest: text('release_digest').notNull(),
    stateChangedBy: jsonb('state_changed_by').$type<Actor>(),
    state: text('state').notNull().default('disabled'),
    connectionHealth: text('connection_health').notNull().default('needs_reconnect'),
    lastError: text('last_error'),
    setupKind: text('setup_kind').notNull().default('install'),
    activatedAt: timestamptz('activated_at'),
    cleanupDeadline: timestamptz('cleanup_deadline'),
    // Fences runs, jobs and leases: every release, settings or state change bumps it.
    generation: integer('generation').notNull().default(1),
    // What standalone keys and OAuth grants bind to. Bumped only on disable,
    // uninstall, a grant or execution change, and reconnect, so a plain upgrade
    // or settings change keeps them valid.
    grantGeneration: integer('grant_generation').notNull().default(1),
    grantedActor: text('granted_actor').notNull(),
    grantedScopes: jsonb('granted_scopes').notNull(),
    /** Platform capabilities an admin approved, such as `model` (model calls spec 3.1). */
    grantedUses: jsonb('granted_uses').$type<string[]>().notNull().default([]),
    settings: jsonb('settings').notNull().default({}),
    settingsRevision: integer('settings_revision').notNull().default(1),
    bindings: jsonb('bindings'),
    // Zero identifies pre-binding installations. New installs start at one.
    bindingsRevision: integer('bindings_revision').notNull().default(0),
    /**
     * The newest release digest the automatic upgrade checked and left for an
     * admin to approve (extensions/auto-upgrade.ts), so it is not planned again
     * until a newer release ships.
     */
    upgradeHeldDigest: text('upgrade_held_digest'),
    /**
     * Why `upgrade_held_digest` is held: a hold reason from auto-upgrade.ts,
     * `downgraded` after an admin moved back, or the code of the error that
     * stopped the upgrade. Shown on the extension's card; null with no hold.
     */
    upgradeHeldReason: text('upgrade_held_reason'),
    upgradeInputKeys: text('upgrade_input_keys').array(),
    upgradeSetupFailed: boolean('upgrade_setup_failed').notNull().default(false),
    versionChangedAt: timestamptz('version_changed_at'),
    createdBy: jsonb('created_by').$type<Actor>().notNull(),
    lastClaimedAt: timestamptz('last_claimed_at'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    unique('extension_installations_ws_id_uq').on(t.workspaceId, t.id),
    unique('extension_installations_registration_uq').on(t.workspaceId, t.registrationId),
    // Automatic-upgrade discovery reads active installations by registration.
    index('extension_installations_active_registration_idx')
      .on(t.registrationId, t.updatedAt, t.id)
      .where(sql`${t.state} = 'active'`),
    check(
      'extension_installations_state',
      sql`${t.state} in ('installing', 'active', 'setup_failed', 'disabled', 'upgrading', 'uninstalling', 'uninstalled')`,
    ),
    check('extension_installations_actor', sql`${t.grantedActor} in ('agent', 'integration')`),
    check('extension_installations_generation', sql`${t.generation} > 0`),
    check('extension_installations_grant_generation', sql`${t.grantGeneration} > 0`),
    pgPolicy('extension_installations_workspace', {
      for: 'all',
      to: 'retainer_app',
      using: sql`${t.workspaceId} = nullif(current_setting('app.workspace_id', true), '')::uuid`,
      withCheck: sql`${t.workspaceId} = nullif(current_setting('app.workspace_id', true), '')::uuid`,
    }),
  ],
).enableRLS();

// Standalone credentials bind a reviewed workspace grant, never the installer's ongoing membership.
export const extensionCredentials = pgTable(
  'extension_credentials',
  {
    id: id(),
    workspaceId: workspaceId(),
    installationId: uuid('installation_id').notNull(),
    // The installation's grant_generation when issued; valid only while they match.
    generation: integer('generation').notNull(),
    kind: text('kind').notNull(),
    keyHash: text('key_hash'),
    prefix: text('prefix'),
    clientId: text('client_id'),
    subjectId: text('subject_id'),
    scopes: jsonb('scopes').$type<('read' | 'write')[]>().notNull(),
    createdBy: jsonb('created_by').$type<Actor>().notNull(),
    createdAt: createdAt(),
    revokedAt: timestamptz('revoked_at'),
    pending: boolean('pending').notNull().default(false),
  },
  (t) => [
    unique('extension_credentials_ws_id_uq').on(t.workspaceId, t.id),
    unique('extension_credentials_hash_uq').on(t.keyHash),
    tenantFk(
      'extension_credentials_install_fk',
      [t.workspaceId, t.installationId],
      [extensionInstallations.workspaceId, extensionInstallations.id],
    ),
    index('extension_credentials_install_idx').on(t.workspaceId, t.installationId),
    check(
      'extension_credentials_kind',
      sql`(${t.kind}='key' and ${t.keyHash} is not null and ${t.prefix} is not null and ${t.clientId} is null and ${t.subjectId} is null)
      or (${t.kind}='oauth' and ${t.keyHash} is null and ${t.prefix} is null and ${t.clientId} is not null and ${t.subjectId} is not null)`,
    ),
    check('extension_credentials_generation', sql`${t.generation}>0`),
    check('extension_credentials_pending', sql`not ${t.pending} or ${t.kind}='oauth'`),
    check(
      'extension_credentials_scopes',
      sql`jsonb_typeof(${t.scopes})='array' and jsonb_array_length(${t.scopes}) between 1 and 2 and ${t.scopes}<@'["read","write"]'::jsonb`,
    ),
    pgPolicy('extension_credentials_workspace', {
      for: 'all',
      to: 'retainer_app',
      using: sql`${t.workspaceId}=nullif(current_setting('app.workspace_id',true),'')::uuid`,
      withCheck: sql`${t.workspaceId}=nullif(current_setting('app.workspace_id',true),'')::uuid`,
    }),
  ],
).enableRLS();

/** OAuth consent references preserve workspace UUIDs for person grants and use credential UUIDs for installations. */
export const oauthGrantReferences = pgTable(
  'oauth_grant_references',
  {
    id: id(),
    workspaceId: uuid('workspace_id').references(() => workspaces.id, { onDelete: 'cascade' }),
    kind: text('kind').notNull(),
    credentialId: uuid('credential_id'),
    cliLoginId: uuid('cli_login_id').references(() => cliLogins.id, { onDelete: 'cascade' }),
    recorderSchedule: boolean('recorder_schedule').notNull().default(false),
    recorderLinkedIn: boolean('recorder_linkedin').notNull().default(false),
    /** The Companion installation: its next sign-in replaces this one. */
    deviceId: uuid('device_id'),
    deviceName: text('device_name'),
  },
  (t) => [
    unique('oauth_grant_references_ws_id_uq').on(t.workspaceId, t.id),
    tenantFk(
      'oauth_grant_references_credential_fk',
      [t.workspaceId, t.credentialId],
      [extensionCredentials.workspaceId, extensionCredentials.id],
    ),
    index('oauth_grant_references_credential_idx').on(t.workspaceId, t.credentialId),
    index('oauth_grant_references_cli_login_idx').on(t.cliLoginId),
    check(
      'oauth_grant_references_kind',
      sql`(${t.kind}='person' and ${t.workspaceId} is not null and ${t.id}=${t.workspaceId} and ${t.credentialId} is null and ${t.cliLoginId} is null)
      or (${t.kind}='installation' and ${t.workspaceId} is not null and ${t.credentialId} is not null and ${t.id}=${t.credentialId} and ${t.cliLoginId} is null)
      or (${t.kind}='cli' and ${t.workspaceId} is null and ${t.credentialId} is null and ${t.cliLoginId} is not null and ${t.id}=${t.cliLoginId})
      or (${t.kind}='recorder' and ${t.workspaceId} is not null and ${t.credentialId} is null and ${t.cliLoginId} is null)`,
    ),
    pgPolicy('oauth_grant_references_installation', {
      for: 'all',
      to: 'retainer_app',
      using: sql`${t.workspaceId}=nullif(current_setting('app.workspace_id',true),'')::uuid and ${t.kind}='installation'`,
      withCheck: sql`${t.workspaceId}=nullif(current_setting('app.workspace_id',true),'')::uuid and ${t.kind}='installation'`,
    }),
  ],
).enableRLS();

export const extensionContributions = pgTable(
  'extension_contributions',
  {
    id: id(),
    workspaceId: workspaceId(),
    installationId: uuid('installation_id').notNull(),
    kind: text('kind').notNull(),
    universalId: uuid('universal_id').notNull(),
    elementId: uuid('element_id').notNull(),
    definition: jsonb('definition').notNull(),
  },
  (t) => [
    tenantFk(
      'extension_contributions_install_fk',
      [t.workspaceId, t.installationId],
      [extensionInstallations.workspaceId, extensionInstallations.id],
    ),
    index('extension_contributions_install_idx').on(t.workspaceId, t.installationId),
    unique('extension_contributions_owner_uq').on(t.workspaceId, t.kind, t.universalId),
    pgPolicy('extension_contributions_workspace', {
      for: 'all',
      to: 'retainer_app',
      using: sql`${t.workspaceId} = nullif(current_setting('app.workspace_id', true), '')::uuid`,
      withCheck: sql`${t.workspaceId} = nullif(current_setting('app.workspace_id', true), '')::uuid`,
    }),
  ],
).enableRLS();

export const extensionReceipts = pgTable(
  'extension_receipts',
  {
    id: id(),
    workspaceId: workspaceId(),
    key: text('key').notNull(),
    requestHash: text('request_hash').notNull(),
    installationId: uuid('installation_id').notNull(),
    generation: integer('generation').notNull(),
    response: jsonb('response').notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    tenantFk(
      'extension_receipts_install_fk',
      [t.workspaceId, t.installationId],
      [extensionInstallations.workspaceId, extensionInstallations.id],
    ),
    index('extension_receipts_install_idx').on(t.workspaceId, t.installationId),
    unique('extension_receipts_key_uq').on(t.workspaceId, t.key),
    pgPolicy('extension_receipts_workspace', {
      for: 'all',
      to: 'retainer_app',
      using: sql`${t.workspaceId} = nullif(current_setting('app.workspace_id', true), '')::uuid`,
      withCheck: sql`${t.workspaceId} = nullif(current_setting('app.workspace_id', true), '')::uuid`,
    }),
  ],
).enableRLS();

/** A person's credential boundary; the installation still owns every grant and CRM write. */
export const extensionConnections = pgTable(
  'extension_connections',
  {
    id: id(),
    workspaceId: workspaceId(),
    installationId: uuid('installation_id').notNull(),
    owner: jsonb('owner').$type<Actor>().notNull(),
    ownerId: text('owner_id').notNull(),
    state: text('state').notNull().default('connecting'),
    health: text('health').notNull().default('ok'),
    lastError: text('last_error'),
    generation: integer('generation').notNull().default(1),
    settings: jsonb('settings')
      .$type<Record<string, string | boolean | number>>()
      .notNull()
      .default({}),
    settingsRevision: integer('settings_revision').notNull().default(1),
    sourceAccountId: uuid('source_account_id'),
    disconnectFunctionId: uuid('disconnect_function_id'),
    /** The secrets the reviewed disconnect hook declares; written with disconnect_function_id. */
    disconnectSecrets: text('disconnect_secrets').array().notNull().default(sql`'{}'::text[]`),
    /** How the member connected, fixed at creation (Tamloot connect spec 4.3). */
    credential: text('credential').notNull().default('key'),
    /** When the member clicked Connect, for an OAuth connection. */
    authorizationStartedAt: timestamptz('authorization_started_at'),
    /** A cleanup that held provider credentials did not finish (spec 4.7). */
    releaseIncompleteAt: timestamptz('release_incomplete_at'),
    releaseNoticeDismissedAt: timestamptz('release_notice_dismissed_at'),
    /** Incident IDs already recorded, at most 32, oldest dropped first. */
    releaseIncidents: text('release_incidents').array().notNull().default(sql`'{}'::text[]`),
    lastClaimedAt: timestamptz('last_claimed_at'),
    createdAt: createdAt(),
    connectedAt: timestamptz('connected_at'),
    disconnectedAt: timestamptz('disconnected_at'),
  },
  (t) => [
    unique('extension_connections_scope_uq').on(t.workspaceId, t.installationId, t.id),
    check('extension_connections_credential', sql`${t.credential} in ('key','oauth')`),
    check('extension_connections_release_incidents', sql`cardinality(${t.releaseIncidents})<=32`),
    index('extension_connections_account_idx').on(t.workspaceId, t.sourceAccountId),
    uniqueIndex('extension_connections_owner_uq')
      .on(t.workspaceId, t.installationId, t.ownerId)
      .where(sql`${t.state}<>'disconnected'`),
    tenantFk(
      'extension_connections_install_fk',
      [t.workspaceId, t.installationId],
      [extensionInstallations.workspaceId, extensionInstallations.id],
    ),
    tenantFk(
      'extension_connections_account_fk',
      [t.workspaceId, t.sourceAccountId],
      [sourceAccounts.workspaceId, sourceAccounts.id],
    ),
    check(
      'extension_connections_owner',
      sql`coalesce(${t.owner}->>'type'='user' and ${t.owner}->>'id'=${t.ownerId} and length(${t.ownerId})>0,false)`,
    ),
    check(
      'extension_connections_state',
      sql`${t.state} in ('connecting','active','setup_failed','needs_reconnect','disconnected')`,
    ),
    check('extension_connections_health', sql`${t.health} in ('ok','needs_reconnect','degraded')`),
    check('extension_connections_versions', sql`${t.generation}>0 and ${t.settingsRevision}>0`),
    pgPolicy('extension_connections_workspace', {
      for: 'all',
      to: 'retainer_app',
      using: sql`${t.workspaceId}=nullif(current_setting('app.workspace_id',true),'')::uuid`,
      withCheck: sql`${t.workspaceId}=nullif(current_setting('app.workspace_id',true),'')::uuid`,
    }),
  ],
).enableRLS();

/** One OAuth handshake in progress (Tamloot connect spec 4.3). The state is stored only hashed. */
export const extensionAuthorizations = pgTable(
  'extension_authorizations',
  {
    id: id(),
    workspaceId: workspaceId(),
    installationId: uuid('installation_id').notNull(),
    /** The existing connection (reconnect) or the draft ID of a new one. */
    connectionId: uuid('connection_id').notNull(),
    ownerId: text('owner_id').notNull(),
    stateHash: text('state_hash').notNull(),
    /** Gmail OAuth is completed by the external provider. */
    verifierRef: uuid('verifier_ref'),
    settings: jsonb('settings')
      .$type<Record<string, string | boolean | number>>()
      .notNull()
      .default({}),
    reconnect: boolean('reconnect').notNull().default(false),
    expectedGeneration: integer('expected_generation'),
    createdAt: createdAt(),
    expiresAt: timestamptz('expires_at').notNull(),
    consumedAt: timestamptz('consumed_at'),
  },
  (t) => [
    uniqueIndex('extension_authorizations_state_uq').on(t.workspaceId, t.stateHash),
    index('extension_authorizations_connection_idx').on(t.workspaceId, t.connectionId),
    index('extension_authorizations_owner_idx').on(t.workspaceId, t.installationId, t.ownerId),
    tenantFk(
      'extension_authorizations_install_fk',
      [t.workspaceId, t.installationId],
      [extensionInstallations.workspaceId, extensionInstallations.id],
    ),
    check('extension_authorizations_state_hash', sql`${t.stateHash} ~ '^[a-f0-9]{64}$'`),
    pgPolicy('extension_authorizations_workspace', {
      for: 'all',
      to: 'retainer_app',
      using: sql`${t.workspaceId}=nullif(current_setting('app.workspace_id',true),'')::uuid`,
      withCheck: sql`${t.workspaceId}=nullif(current_setting('app.workspace_id',true),'')::uuid`,
    }),
  ],
).enableRLS();

/** An OAuth session may outlive its member, installation or workspace. Keep only its exact
 * provider attempt identity and claimed connection ID until cleanup has confirmed completion. */
export const gmailAuthorizationCleanups = pgTable(
  'gmail_authorization_cleanups',
  {
    attemptId: uuid('attempt_id').primaryKey(),
    workspaceId: uuid('workspace_id').notNull(),
    providerUserId: text('provider_user_id').notNull(),
    authConfigId: text('auth_config_id').notNull(),
    boundConnectionId: text('bound_connection_id'),
    nextAttemptAt: timestamptz('next_attempt_at').notNull(),
    finalCheckAt: timestamptz('final_check_at').notNull(),
    fence: integer('fence').notNull().default(0),
  },
  (t) => [
    index('gmail_authorization_cleanups_due_idx').on(t.nextAttemptAt, t.attemptId),
    pgPolicy('gmail_authorization_cleanups_workspace', {
      for: 'all',
      to: 'retainer_app',
      using: sql`${t.workspaceId}=nullif(current_setting('app.workspace_id',true),'')::uuid`,
      withCheck: sql`${t.workspaceId}=nullif(current_setting('app.workspace_id',true),'')::uuid`,
    }),
    pgPolicy('gmail_authorization_cleanups_executor', {
      for: 'all',
      to: 'retainer_executor',
      using: sql`true`,
      withCheck: sql`true`,
    }),
  ],
).enableRLS();

export const extensionJobs = pgTable(
  'extension_jobs',
  {
    id: id(),
    workspaceId: workspaceId(),
    installationId: uuid('installation_id').notNull(),
    connectionId: uuid('connection_id'),
    sourceItemId: uuid('source_item_id'),
    generation: integer('generation').notNull(),
    connectionGeneration: integer('connection_generation'),
    releaseDigest: text('release_digest').notNull(),
    functionId: uuid('function_id').notNull(),
    input: jsonb('input').notNull(),
    /** Server-copied IDs/keys only, so an accepted trigger survives public-feed retention. */
    changeSnapshot: jsonb('change_snapshot'),
    triggerKind: text('trigger_kind').notNull().default('job'),
    inputHash: text('input_hash').notNull(),
    dedupeKey: text('dedupe_key').notNull(),
    cause: jsonb('cause').$type<string[]>().notNull().default([]),
    /**
     * Server-derived trigger hops behind this job; null means `cause.length`.
     * A chain a standalone app inherits through `Retainer-Caused-By` excludes
     * installations but adds no depth (extensions spec §9.4).
     */
    causeDepth: integer('cause_depth'),
    /**
     * The secret settings the claimed function declares, copied from the pinned
     * release at claim. Broker admission releases only these (extensions spec §8).
     */
    runSecrets: text('run_secrets').array(),
    /** The pinned release's standalone tool needs a live app credential at broker admission. */
    runRequiresCredential: boolean('run_requires_credential').notNull().default(false),
    status: text('status').notNull().default('queued'),
    leaseOwner: text('lease_owner'),
    fence: bigint('fence', { mode: 'number' }).notNull().default(0),
    leaseUntil: timestamptz('lease_until'),
    runUntil: timestamptz('run_until'),
    attempt: integer('attempt').notNull().default(0),
    cycleAttempt: integer('cycle_attempt').notNull().default(0),
    availableAt: timestamptz('available_at').notNull().defaultNow(),
    expiresAt: timestamptz('expires_at').notNull().default(sql`now() + interval '24 hours'`),
    code: text('code'),
    /**
     * A tool call's output, checked against the tool's `outputSchema` when the
     * run succeeds (extensions-tools spec 3). Null for every other job.
     */
    output: jsonb('output'),
    /** The member who started this tool from a button; polls must come from them (spec 4). */
    callerUserId: text('caller_user_id'),
    /**
     * The agent task this invocation waits for (`waiting`), or whose answer
     * this child job carries (agent spec §9.2).
     */
    agentTaskId: uuid('agent_task_id'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    foreignKey({
      name: 'extension_jobs_connection_fk',
      columns: [t.workspaceId, t.installationId, t.connectionId],
      foreignColumns: [
        extensionConnections.workspaceId,
        extensionConnections.installationId,
        extensionConnections.id,
      ],
    }).onDelete('cascade'),
    unique('extension_jobs_ws_id_uq').on(t.workspaceId, t.id),
    unique('extension_jobs_dedupe_uq')
      .on(
        t.workspaceId,
        t.installationId,
        t.connectionId,
        t.connectionGeneration,
        t.generation,
        t.dedupeKey,
      )
      .nullsNotDistinct(),
    // Tool calls have a lane of their own, so a call never waits behind a
    // long sync of the same installation (extensions-tools spec 4).
    uniqueIndex('extension_jobs_one_running_uq')
      .on(t.workspaceId, t.installationId)
      .where(
        sql`${t.status} = 'running' and ${t.connectionId} is null and ${t.triggerKind} <> 'tool'`,
      ),
    uniqueIndex('extension_jobs_one_running_connection_uq')
      .on(t.workspaceId, t.installationId, t.connectionId)
      .where(
        sql`${t.status} = 'running' and ${t.connectionId} is not null and ${t.triggerKind} <> 'tool'`,
      ),
    uniqueIndex('extension_jobs_one_running_tool_uq')
      .on(t.workspaceId, t.installationId)
      .where(
        sql`${t.status} = 'running' and ${t.connectionId} is null and ${t.triggerKind} = 'tool'`,
      ),
    uniqueIndex('extension_jobs_one_running_tool_connection_uq')
      .on(t.workspaceId, t.installationId, t.connectionId)
      .where(
        sql`${t.status} = 'running' and ${t.connectionId} is not null and ${t.triggerKind} = 'tool'`,
      ),
    check(
      'extension_jobs_tool_caller',
      sql`${t.triggerKind} = 'tool' or (${t.output} is null and ${t.callerUserId} is null)`,
    ),
    check(
      'extension_jobs_connection_generation',
      sql`(${t.connectionId} is null and ${t.connectionGeneration} is null) or (${t.connectionId} is not null and ${t.connectionGeneration} is not null and ${t.connectionGeneration}>0)`,
    ),
    index('extension_jobs_due_idx').on(t.status, t.availableAt),
    index('extension_jobs_retention_idx')
      .on(t.updatedAt, t.workspaceId)
      .where(sql`${t.status} in ('succeeded','failed','cancelled')`),
    index('extension_jobs_expiry_idx')
      .on(t.expiresAt, t.workspaceId)
      .where(sql`${t.status} in ('queued','running')`),
    index('extension_jobs_install_idx').on(t.workspaceId, t.installationId, t.createdAt),
    // Connection drains also look up jobs without an installation predicate.
    index('extension_jobs_connection_generation_status_idx').on(
      t.connectionId,
      t.connectionGeneration,
      t.status,
    ),
    /** Finds a record's newest live change job, which a later change may coalesce into (R9). */
    index('extension_jobs_coalesce_idx')
      .on(t.installationId, t.functionId, sql`(${t.changeSnapshot}->>'record_id')`)
      .where(sql`${t.status} in ('queued','running') and ${t.triggerKind} = 'change'`),
    index('extension_jobs_source_idx').on(t.workspaceId, t.sourceItemId),
    foreignKey({
      name: 'extension_jobs_source_fk',
      columns: [t.workspaceId, t.sourceItemId],
      foreignColumns: [sourceItems.workspaceId, sourceItems.id],
    }),
    tenantFk(
      'extension_jobs_install_fk',
      [t.workspaceId, t.installationId],
      [extensionInstallations.workspaceId, extensionInstallations.id],
    ),
    check(
      'extension_jobs_status',
      sql`${t.status} in ('queued', 'running', 'waiting', 'succeeded', 'failed', 'cancelled')`,
    ),
    pgPolicy('extension_jobs_workspace', {
      for: 'all',
      to: 'retainer_app',
      using: sql`${t.workspaceId} = nullif(current_setting('app.workspace_id', true), '')::uuid`,
      withCheck: sql`${t.workspaceId} = nullif(current_setting('app.workspace_id', true), '')::uuid`,
    }),
  ],
).enableRLS();

export const extensionAttempts = pgTable(
  'extension_attempts',
  {
    id: id(),
    workspaceId: workspaceId(),
    jobId: uuid('job_id').notNull(),
    attempt: integer('attempt').notNull(),
    fence: bigint('fence', { mode: 'number' }).notNull(),
    status: text('status').notNull(),
    code: text('code'),
    startedAt: timestamptz('started_at').notNull().defaultNow(),
    finishedAt: timestamptz('finished_at'),
    /** Only destination field IDs and dispositions from writes to the trigger record. */
    mappedFields: jsonb('mapped_fields').$type<Record<string, ExtensionRunFieldStatus>>(),
  },
  (t) => [
    tenantFk(
      'extension_attempts_job_fk',
      [t.workspaceId, t.jobId],
      [extensionJobs.workspaceId, extensionJobs.id],
    ),
    unique('extension_attempts_job_attempt_uq').on(t.workspaceId, t.jobId, t.attempt),
    pgPolicy('extension_attempts_workspace', {
      for: 'all',
      to: 'retainer_app',
      using: sql`${t.workspaceId} = nullif(current_setting('app.workspace_id', true), '')::uuid`,
      withCheck: sql`${t.workspaceId} = nullif(current_setting('app.workspace_id', true), '')::uuid`,
    }),
  ],
).enableRLS();

export const extensionKv = pgTable(
  'extension_kv',
  {
    workspaceId: workspaceId(),
    installationId: uuid('installation_id').notNull(),
    connectionId: uuid('connection_id'),
    key: text('key').notNull(),
    value: jsonb('value').notNull(),
    revision: integer('revision').notNull().default(1),
  },
  (t) => [
    foreignKey({
      name: 'extension_kv_connection_fk',
      columns: [t.workspaceId, t.installationId, t.connectionId],
      foreignColumns: [
        extensionConnections.workspaceId,
        extensionConnections.installationId,
        extensionConnections.id,
      ],
    }).onDelete('cascade'),
    unique('extension_kv_scope_uq')
      .on(t.workspaceId, t.installationId, t.connectionId, t.key)
      .nullsNotDistinct(),
    tenantFk(
      'extension_kv_install_fk',
      [t.workspaceId, t.installationId],
      [extensionInstallations.workspaceId, extensionInstallations.id],
    ),
    check('extension_kv_value_size', sql`octet_length(${t.value}::text) <= 65536`),
    pgPolicy('extension_kv_workspace', {
      for: 'all',
      to: 'retainer_app',
      using: sql`${t.workspaceId} = nullif(current_setting('app.workspace_id', true), '')::uuid`,
      withCheck: sql`${t.workspaceId} = nullif(current_setting('app.workspace_id', true), '')::uuid`,
    }),
  ],
).enableRLS();

export const extensionWriteBudgets = pgTable(
  'extension_write_budgets',
  {
    workspaceId: workspaceId(),
    installationId: uuid('installation_id').notNull(),
    connectionId: uuid('connection_id'),
    windowStart: timestamptz('window_start').notNull(),
    count: integer('count').notNull(),
  },
  (t) => [
    foreignKey({
      name: 'extension_write_budgets_connection_fk',
      columns: [t.workspaceId, t.installationId, t.connectionId],
      foreignColumns: [
        extensionConnections.workspaceId,
        extensionConnections.installationId,
        extensionConnections.id,
      ],
    }).onDelete('cascade'),
    unique('extension_write_budgets_scope_uq')
      .on(t.workspaceId, t.installationId, t.connectionId)
      .nullsNotDistinct(),
    tenantFk(
      'extension_write_budgets_install_fk',
      [t.workspaceId, t.installationId],
      [extensionInstallations.workspaceId, extensionInstallations.id],
    ),
    pgPolicy('extension_write_budgets_workspace', {
      for: 'all',
      to: 'retainer_app',
      using: sql`${t.workspaceId} = nullif(current_setting('app.workspace_id', true), '')::uuid`,
      withCheck: sql`${t.workspaceId} = nullif(current_setting('app.workspace_id', true), '')::uuid`,
    }),
  ],
).enableRLS();

export const extensionPendingSecrets = pgTable(
  'extension_pending_secrets',
  {
    id: id(),
    workspaceId: workspaceId(),
    connectionId: uuid('connection_id'),
    ownerId: text('owner_id'),
    draftInstallationId: uuid('draft_installation_id').notNull(),
    releaseDigest: text('release_digest'),
    registrationId: uuid('registration_id').notNull(),
    name: text('name').notNull(),
    envelope: jsonb('envelope').notNull(),
    createdBy: jsonb('created_by').$type<Actor>().notNull(),
    createdAt: createdAt(),
    expiresAt: timestamptz('expires_at').notNull().default(sql`now()+interval '15 minutes'`),
    consumedAt: timestamptz('consumed_at'),
  },
  (t) => [
    index('extension_pending_secrets_ws_expiry_idx').on(t.workspaceId, t.expiresAt),
    pgPolicy('extension_pending_secrets_workspace', {
      for: 'all',
      to: 'retainer_secret_broker',
      using: sql`${t.workspaceId} = nullif(current_setting('app.workspace_id', true), '')::uuid`,
      withCheck: sql`${t.workspaceId} = nullif(current_setting('app.workspace_id', true), '')::uuid`,
    }),
  ],
).enableRLS();
export const extensionSecrets = pgTable(
  'extension_secrets',
  {
    workspaceId: workspaceId(),
    installationId: uuid('installation_id').notNull(),
    connectionId: uuid('connection_id'),
    name: text('name').notNull(),
    envelope: jsonb('envelope').notNull(),
    revision: integer('revision').notNull().default(1),
    deleteAfter: timestamptz('delete_after'),
  },
  (t) => [
    foreignKey({
      name: 'extension_secrets_connection_fk',
      columns: [t.workspaceId, t.installationId, t.connectionId],
      foreignColumns: [
        extensionConnections.workspaceId,
        extensionConnections.installationId,
        extensionConnections.id,
      ],
    }).onDelete('cascade'),
    unique('extension_secrets_scope_uq')
      .on(t.workspaceId, t.installationId, t.connectionId, t.name)
      .nullsNotDistinct(),
    tenantFk(
      'extension_secrets_install_fk',
      [t.workspaceId, t.installationId],
      [extensionInstallations.workspaceId, extensionInstallations.id],
    ),
    pgPolicy('extension_secrets_workspace', {
      for: 'all',
      to: 'retainer_secret_broker',
      using: sql`${t.workspaceId} = nullif(current_setting('app.workspace_id', true), '')::uuid`,
      withCheck: sql`${t.workspaceId} = nullif(current_setting('app.workspace_id', true), '')::uuid`,
    }),
  ],
).enableRLS();

export const extensionSchedules = pgTable(
  'extension_schedules',
  {
    workspaceId: workspaceId(),
    installationId: uuid('installation_id').notNull(),
    connectionId: uuid('connection_id'),
    functionId: uuid('function_id').notNull(),
    nextDueAt: timestamptz('next_due_at').notNull(),
    lastOccurrence: timestamptz('last_occurrence'),
  },
  (t) => [
    foreignKey({
      name: 'extension_schedules_connection_fk',
      columns: [t.workspaceId, t.installationId, t.connectionId],
      foreignColumns: [
        extensionConnections.workspaceId,
        extensionConnections.installationId,
        extensionConnections.id,
      ],
    }).onDelete('cascade'),
    unique('extension_schedules_scope_uq')
      .on(t.workspaceId, t.installationId, t.connectionId, t.functionId)
      .nullsNotDistinct(),
    tenantFk(
      'extension_schedules_install_fk',
      [t.workspaceId, t.installationId],
      [extensionInstallations.workspaceId, extensionInstallations.id],
    ),
    pgPolicy('extension_schedules_workspace', {
      for: 'all',
      to: 'retainer_app',
      using: sql`${t.workspaceId} = nullif(current_setting('app.workspace_id', true), '')::uuid`,
      withCheck: sql`${t.workspaceId} = nullif(current_setting('app.workspace_id', true), '')::uuid`,
    }),
  ],
).enableRLS();

/** Metadata only: immutable bytes are held by an external storage adapter. */
export const files = pgTable(
  'files',
  {
    id: id(),
    workspaceId: workspaceId(),
    installationId: uuid('installation_id'),
    sourceItemId: uuid('source_item_id'),
    storageId: text('storage_id').notNull().default('local-v1'),
    objectKey: text('object_key').notNull(),
    metadata: jsonb('metadata').notNull(),
    bytes: integer('bytes').notNull(),
    state: text('state').notNull().default('pending'),
    createdBy: jsonb('created_by').$type<Actor>().notNull(),
    requestKey: text('request_key').notNull(),
    requestHash: text('request_hash').notNull(),
    uploadExpiresAt: timestamptz('upload_expires_at')
      .notNull()
      .default(sql`clock_timestamp()+interval '5 minutes'`),
    expiresAt: timestamptz('expires_at')
      .notNull()
      .default(sql`clock_timestamp()+interval '24 hours'`),
    createdAt: createdAt(),
  },
  (t) => [
    unique('files_ws_id_uq').on(t.workspaceId, t.id),
    foreignKey({
      name: 'files_installation_fk',
      columns: [t.workspaceId, t.installationId],
      foreignColumns: [extensionInstallations.workspaceId, extensionInstallations.id],
    }),
    unique('files_object_key_uq').on(t.objectKey),
    unique('files_request_key_uq').on(t.workspaceId, t.requestKey),
    index('files_expiry_idx').on(t.workspaceId, t.expiresAt),
    index('files_installation_idx').on(t.workspaceId, t.installationId),
    index('files_source_idx').on(t.workspaceId, t.sourceItemId),
    foreignKey({
      name: 'files_source_fk',
      columns: [t.workspaceId, t.sourceItemId],
      foreignColumns: [sourceItems.workspaceId, sourceItems.id],
    }),
    check('files_state', sql`${t.state} in ('pending','ready','erasing','erased')`),
    check('files_bytes', sql`${t.bytes}>0 and ${t.bytes}<=26214400`),
    pgPolicy('files_workspace', {
      for: 'all',
      to: 'retainer_app',
      using: sql`${t.workspaceId}=nullif(current_setting('app.workspace_id',true),'')::uuid`,
      withCheck: sql`${t.workspaceId}=nullif(current_setting('app.workspace_id',true),'')::uuid`,
    }),
  ],
).enableRLS();
export const fileReferences = pgTable(
  'file_references',
  {
    workspaceId: workspaceId(),
    fileId: uuid('file_id').notNull(),
    assertionId: uuid('assertion_id').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.workspaceId, t.fileId, t.assertionId] }),
    tenantFk('file_references_file_fk', [t.workspaceId, t.fileId], [files.workspaceId, files.id]),
    tenantFk(
      'file_references_assertion_fk',
      [t.workspaceId, t.assertionId],
      [fieldAssertions.workspaceId, fieldAssertions.id],
    ),
    index('file_references_assertion_idx').on(t.workspaceId, t.assertionId),
    pgPolicy('file_references_workspace', {
      for: 'all',
      to: 'retainer_app',
      using: sql`${t.workspaceId}=nullif(current_setting('app.workspace_id',true),'')::uuid`,
      withCheck: sql`${t.workspaceId}=nullif(current_setting('app.workspace_id',true),'')::uuid`,
    }),
  ],
).enableRLS();
/** Must survive workspace cascades until every stored version is erased. Opaque keys only. */
export const fileDeletions = pgTable(
  'file_deletions',
  {
    id: id(),
    workspaceId: uuid('workspace_id').notNull(),
    storageId: text('storage_id').notNull().default('local-v1'),
    objectKey: text('object_key').notNull(),
    status: text('status').notNull().default('queued'),
    availableAt: timestamptz('available_at').notNull().defaultNow(),
    leaseUntil: timestamptz('lease_until'),
    fence: bigint('fence', { mode: 'number' }).notNull().default(0),
    attempt: integer('attempt').notNull().default(0),
    code: text('code'),
    createdAt: createdAt(),
  },
  (t) => [
    unique('file_deletions_object_key_uq').on(t.objectKey),
    index('file_deletions_due_idx').on(t.status, t.availableAt),
    pgPolicy('file_deletions_workspace', {
      for: 'all',
      to: 'retainer_app',
      using: sql`${t.workspaceId}=nullif(current_setting('app.workspace_id',true),'')::uuid`,
      withCheck: sql`${t.workspaceId}=nullif(current_setting('app.workspace_id',true),'')::uuid`,
    }),
  ],
).enableRLS();

// Stable provider identities outlive installations; evidence revisions never mutate in place.
export const sourceAccounts = pgTable(
  'source_accounts',
  {
    id: id(),
    workspaceId: workspaceId(),
    registrationId: uuid('registration_id').notNull(),
    provider: text('provider').notNull(),
    namespace: text('namespace').notNull(),
    identity: text('identity').notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    unique('source_accounts_ws_id_uq').on(t.workspaceId, t.id),
    unique('source_accounts_identity_uq').on(
      t.workspaceId,
      t.registrationId,
      t.provider,
      t.namespace,
    ),
    pgPolicy('source_accounts_workspace', {
      for: 'all',
      to: 'retainer_app',
      using: sql`${t.workspaceId}=nullif(current_setting('app.workspace_id',true),'')::uuid`,
      withCheck: sql`${t.workspaceId}=nullif(current_setting('app.workspace_id',true),'')::uuid`,
    }),
  ],
).enableRLS();
export const sourceBindings = pgTable(
  'source_bindings',
  {
    workspaceId: workspaceId(),
    installationId: uuid('installation_id').notNull(),
    connectionId: uuid('connection_id'),
    accountId: uuid('account_id').notNull(),
    generation: integer('generation').notNull(),
    verifiedAt: timestamptz('verified_at').notNull().defaultNow(),
  },
  (t) => [
    unique('source_bindings_account_scope_uq').on(t.workspaceId, t.installationId, t.accountId),
    foreignKey({
      name: 'source_bindings_connection_fk',
      columns: [t.workspaceId, t.installationId, t.connectionId],
      foreignColumns: [
        extensionConnections.workspaceId,
        extensionConnections.installationId,
        extensionConnections.id,
      ],
    }).onDelete('cascade'),
    unique('source_bindings_scope_uq')
      .on(t.workspaceId, t.installationId, t.connectionId)
      .nullsNotDistinct(),
    tenantFk(
      'source_bindings_install_fk',
      [t.workspaceId, t.installationId],
      [extensionInstallations.workspaceId, extensionInstallations.id],
    ),
    tenantFk(
      'source_bindings_account_fk',
      [t.workspaceId, t.accountId],
      [sourceAccounts.workspaceId, sourceAccounts.id],
    ),
    index('source_bindings_account_idx').on(t.workspaceId, t.accountId),
    pgPolicy('source_bindings_workspace', {
      for: 'all',
      to: 'retainer_app',
      using: sql`${t.workspaceId}=nullif(current_setting('app.workspace_id',true),'')::uuid`,
      withCheck: sql`${t.workspaceId}=nullif(current_setting('app.workspace_id',true),'')::uuid`,
    }),
  ],
).enableRLS();
/**
 * People in a source item who weren't in the workspace when it was imported or
 * skipped, so it can be checked again once they are. Never shown or searched,
 * and gone with the item's connection.
 */
export const sourceAwaitedPeople = pgTable(
  'source_awaited_people',
  {
    workspaceId: workspaceId(),
    installationId: uuid('installation_id').notNull(),
    accountId: uuid('account_id').notNull(),
    itemId: uuid('item_id').notNull(),
    /** The participant's handle on the event, if there is one. */
    handle: text('handle').notNull(),
    /** Normalized as `record_identifiers` stores them. */
    emails: text('emails').array().notNull(),
    phones: text('phones').array().notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ columns: [t.workspaceId, t.itemId, t.handle] }),
    foreignKey({
      name: 'source_awaited_people_binding_fk',
      columns: [t.workspaceId, t.installationId, t.accountId],
      foreignColumns: [
        sourceBindings.workspaceId,
        sourceBindings.installationId,
        sourceBindings.accountId,
      ],
    }).onDelete('cascade'),
    tenantFk(
      'source_awaited_people_item_fk',
      [t.workspaceId, t.itemId],
      [sourceItems.workspaceId, sourceItems.id],
    ),
    index('source_awaited_people_binding_idx').on(t.workspaceId, t.installationId, t.accountId),
    pgPolicy('source_awaited_people_workspace', {
      for: 'all',
      to: 'retainer_app',
      using: sql`${t.workspaceId}=nullif(current_setting('app.workspace_id',true),'')::uuid`,
      withCheck: sql`${t.workspaceId}=nullif(current_setting('app.workspace_id',true),'')::uuid`,
    }),
  ],
).enableRLS();
// Only operation clocks and fixed bounds survive KV erasure; no provider cursor or payload.
export const sourceSyncState = pgTable(
  'source_sync_state',
  {
    workspaceId: workspaceId(),
    installationId: uuid('installation_id').notNull(),
    connectionId: uuid('connection_id'),
    generation: integer('generation').notNull(),
    scanId: uuid('scan_id').notNull(),
    mode: text('mode').notNull(),
    lowerBound: timestamptz('lower_bound').notNull(),
    upperBound: timestamptz('upper_bound').notNull(),
    startedAt: timestamptz('started_at').notNull().defaultNow(),
    completedAt: timestamptz('completed_at'),
    lastSuccessfulScanAt: timestamptz('last_successful_scan_at'),
  },
  (t) => [
    foreignKey({
      name: 'source_sync_state_connection_fk',
      columns: [t.workspaceId, t.installationId, t.connectionId],
      foreignColumns: [
        extensionConnections.workspaceId,
        extensionConnections.installationId,
        extensionConnections.id,
      ],
    }).onDelete('cascade'),
    unique('source_sync_state_scope_uq')
      .on(t.workspaceId, t.installationId, t.connectionId)
      .nullsNotDistinct(),
    tenantFk(
      'source_sync_install_fk',
      [t.workspaceId, t.installationId],
      [extensionInstallations.workspaceId, extensionInstallations.id],
    ),
    check('source_sync_mode', sql`${t.mode} in ('created','updated')`),
    check('source_sync_bounds', sql`${t.lowerBound}<=${t.upperBound}`),
    pgPolicy('source_sync_workspace', {
      for: 'all',
      to: 'retainer_app',
      using: sql`${t.workspaceId}=nullif(current_setting('app.workspace_id',true),'')::uuid`,
      withCheck: sql`${t.workspaceId}=nullif(current_setting('app.workspace_id',true),'')::uuid`,
    }),
  ],
).enableRLS();
/** Durable child identities; provider removal and local deletion have different restore rules. */
export const sourceTasks = pgTable(
  'source_tasks',
  {
    id: id(),
    workspaceId: workspaceId(),
    installationId: uuid('installation_id').notNull(),
    accountId: uuid('account_id').notNull(),
    externalId: text('external_id').notNull(),
    itemId: uuid('item_id').notNull(),
    recordId: uuid('record_id').notNull(),
    sourceEventId: uuid('source_event_id').notNull(),
    state: text('state').notNull().default('synced'),
    contentDigest: text('content_digest'),
    actorName: text('actor_name'),
  },
  (t) => [
    unique('source_tasks_identity_uq').on(t.workspaceId, t.accountId, t.externalId),
    tenantFk(
      'source_tasks_install_fk',
      [t.workspaceId, t.installationId],
      [extensionInstallations.workspaceId, extensionInstallations.id],
    ),
    tenantFk(
      'source_tasks_account_fk',
      [t.workspaceId, t.accountId],
      [sourceAccounts.workspaceId, sourceAccounts.id],
    ),
    tenantFk(
      'source_tasks_item_fk',
      [t.workspaceId, t.itemId],
      [sourceItems.workspaceId, sourceItems.id],
    ),
    tenantFk(
      'source_tasks_record_fk',
      [t.workspaceId, t.recordId],
      [records.workspaceId, records.id],
    ),
    tenantFk(
      'source_tasks_event_fk',
      [t.workspaceId, t.sourceEventId],
      [records.workspaceId, records.id],
    ),
    index('source_tasks_install_idx').on(t.workspaceId, t.installationId),
    index('source_tasks_item_idx').on(t.workspaceId, t.itemId),
    index('source_tasks_record_idx').on(t.workspaceId, t.recordId),
    index('source_tasks_event_idx').on(t.workspaceId, t.sourceEventId),
    check('source_tasks_state', sql`${t.state} in ('synced','detached','local_deleted','removed')`),
    pgPolicy('source_tasks_workspace', {
      for: 'all',
      to: 'retainer_app',
      using: sql`${t.workspaceId}=nullif(current_setting('app.workspace_id',true),'')::uuid`,
      withCheck: sql`${t.workspaceId}=nullif(current_setting('app.workspace_id',true),'')::uuid`,
    }),
  ],
).enableRLS();

export const sourceItems = pgTable(
  'source_items',
  {
    id: id(),
    workspaceId: workspaceId(),
    accountId: uuid('account_id').notNull(),
    externalId: text('external_id').notNull(),
    /** The thread of a threaded source's message, whose external ID is `<thread>:<message>`. */
    threadId: text('thread_id').generatedAlwaysAs(
      sql`case when strpos(external_id, ':') > 1 then split_part(external_id, ':', 1) end`,
    ),
    state: text('state').notNull().default('reserved'),
    providerRevision: text('provider_revision'),
    taskWriteRevision: integer('task_write_revision').notNull().default(0),
    preparedJobId: uuid('prepared_job_id'),
    preparedFence: bigint('prepared_fence', { mode: 'number' }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    unique('source_items_ws_id_uq').on(t.workspaceId, t.id),
    unique('source_items_identity_uq').on(t.workspaceId, t.accountId, t.externalId),
    index('source_items_thread_idx')
      .on(t.workspaceId, t.accountId, t.threadId)
      .where(sql`${t.threadId} is not null`),
    tenantFk(
      'source_items_account_fk',
      [t.workspaceId, t.accountId],
      [sourceAccounts.workspaceId, sourceAccounts.id],
    ),
    check(
      'source_items_state',
      sql`${t.state} in ('reserved','live','unavailable','deleted','retracted')`,
    ),
    pgPolicy('source_items_workspace', {
      for: 'all',
      to: 'retainer_app',
      using: sql`${t.workspaceId}=nullif(current_setting('app.workspace_id',true),'')::uuid`,
      withCheck: sql`${t.workspaceId}=nullif(current_setting('app.workspace_id',true),'')::uuid`,
    }),
  ],
).enableRLS();
export const sourceRevisions = pgTable(
  'source_revisions',
  {
    id: id(),
    workspaceId: workspaceId(),
    itemId: uuid('item_id').notNull(),
    eventId: uuid('event_id').notNull(),
    contentDigest: text('content_digest').notNull(),
    providerRevision: text('provider_revision'),
    isCurrent: boolean('is_current').notNull().default(true),
    /** The import delivered this message to its thread's job, or the account sent it: no event trigger sees it. */
    settledForJobs: boolean('settled_for_jobs').notNull().default(false),
    previousEventId: uuid('previous_event_id'),
    createdAt: createdAt(),
  },
  (t) => [
    unique('source_revisions_ws_id_uq').on(t.workspaceId, t.id),
    unique('source_revisions_event_uq').on(t.workspaceId, t.eventId),
    uniqueIndex('source_revisions_current_uq')
      .on(t.workspaceId, t.itemId)
      .where(sql`${t.isCurrent}`),
    index('source_revisions_item_idx').on(t.workspaceId, t.itemId),
    index('source_revisions_previous_idx').on(t.workspaceId, t.previousEventId),
    tenantFk(
      'source_revisions_item_fk',
      [t.workspaceId, t.itemId],
      [sourceItems.workspaceId, sourceItems.id],
    ),
    tenantFk(
      'source_revisions_event_fk',
      [t.workspaceId, t.eventId],
      [records.workspaceId, records.id],
    ),
    // Previous IDs are historical hints only.
    pgPolicy('source_revisions_workspace', {
      for: 'all',
      to: 'retainer_app',
      using: sql`${t.workspaceId}=nullif(current_setting('app.workspace_id',true),'')::uuid`,
      withCheck: sql`${t.workspaceId}=nullif(current_setting('app.workspace_id',true),'')::uuid`,
    }),
  ],
).enableRLS();
/**
 * The full text behind an event, kept out of `records.data` so a long email or
 * transcript never truncates the event's summary (1.3). Any source can store
 * one: a Gmail message, a meeting transcript. Events that share a `thread_id`
 * read as one conversation, oldest first, and activity shows the newest one.
 * Immutable: a changed source logs a new event with a new body.
 */
export const eventBodies = pgTable(
  'event_bodies',
  {
    eventId: uuid('event_id').primaryKey(),
    workspaceId: workspaceId(),
    threadId: uuid('thread_id'),
    occurredAt: timestamptz('occurred_at').notNull(),
    /** The date the source itself reported, when it differs from occurred_at. */
    originalDate: timestamptz('original_date'),
    body: text('body').notNull(),
    search: tsvector('search').notNull(),
  },
  (t) => [
    jobFenceRecord(t.eventId),
    unique('event_bodies_ws_id_uq').on(t.workspaceId, t.eventId),
    tenantFk(
      'event_bodies_event_fk',
      [t.workspaceId, t.eventId],
      [records.workspaceId, records.id],
    ),
    index('event_bodies_thread_idx')
      .on(t.workspaceId, t.threadId, t.occurredAt, t.eventId)
      .where(sql`${t.threadId} is not null`),
    index('event_bodies_search_gin').using('gin', t.workspaceId, t.search),
    pgPolicy('event_bodies_workspace', {
      for: 'all',
      to: 'retainer_app',
      using: sql`${t.workspaceId}=nullif(current_setting('app.workspace_id',true),'')::uuid`,
      withCheck: sql`${t.workspaceId}=nullif(current_setting('app.workspace_id',true),'')::uuid`,
    }),
  ],
).enableRLS();

/** One copy of a Gmail message in a verified member mailbox. */
export const gmailDeliveries = pgTable(
  'gmail_deliveries',
  {
    workspaceId: workspaceId(),
    installationId: uuid('installation_id').notNull(),
    connectionId: uuid('connection_id').notNull(),
    messageId: uuid('message_id').notNull(),
    providerMessageId: text('provider_message_id').notNull(),
    providerThreadId: text('provider_thread_id').notNull(),
  },
  (t) => [
    primaryKey({
      name: 'gmail_deliveries_pk',
      columns: [t.workspaceId, t.connectionId, t.providerMessageId],
    }),
    foreignKey({
      name: 'gmail_deliveries_connection_fk',
      columns: [t.workspaceId, t.installationId, t.connectionId],
      foreignColumns: [
        extensionConnections.workspaceId,
        extensionConnections.installationId,
        extensionConnections.id,
      ],
    }).onDelete('cascade'),
    tenantFk(
      'gmail_deliveries_message_fk',
      [t.workspaceId, t.messageId],
      [eventBodies.workspaceId, eventBodies.eventId],
    ),
    index('gmail_deliveries_connection_idx').on(t.connectionId),
    index('gmail_deliveries_thread_idx').on(t.workspaceId, t.connectionId, t.providerThreadId),
    index('gmail_deliveries_message_idx').on(t.workspaceId, t.messageId),
    pgPolicy('gmail_deliveries_workspace', {
      for: 'all',
      to: 'retainer_app',
      using: sql`${t.workspaceId}=nullif(current_setting('app.workspace_id',true),'')::uuid`,
      withCheck: sql`${t.workspaceId}=nullif(current_setting('app.workspace_id',true),'')::uuid`,
    }),
  ],
).enableRLS();

/**
 * One Gmail draft or send that a member's tool call asked for, keyed by the
 * tool job, so a retried job finishes the same message instead of sending
 * another (extensions-gmail spec, "Drafting and sending").
 */
export const gmailOutbox = pgTable(
  'gmail_outbox',
  {
    workspaceId: workspaceId(),
    jobId: uuid('job_id').notNull(),
    installationId: uuid('installation_id').notNull(),
    connectionId: uuid('connection_id').notNull(),
    action: text('action').$type<'draft' | 'send'>().notNull(),
    state: text('state').$type<'drafted' | 'sending' | 'sent'>().notNull(),
    draftId: text('draft_id').notNull(),
    providerMessageId: text('provider_message_id').notNull(),
    providerThreadId: text('provider_thread_id').notNull(),
    createdAt: timestamptz('created_at').notNull().defaultNow(),
    updatedAt: timestamptz('updated_at').notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ name: 'gmail_outbox_pk', columns: [t.workspaceId, t.jobId] }),
    foreignKey({
      name: 'gmail_outbox_connection_fk',
      columns: [t.workspaceId, t.installationId, t.connectionId],
      foreignColumns: [
        extensionConnections.workspaceId,
        extensionConnections.installationId,
        extensionConnections.id,
      ],
    }).onDelete('cascade'),
    // A row lives as long as its tool job, which job retention deletes.
    foreignKey({
      name: 'gmail_outbox_job_fk',
      columns: [t.workspaceId, t.jobId],
      foreignColumns: [extensionJobs.workspaceId, extensionJobs.id],
    }).onDelete('cascade'),
    index('gmail_outbox_connection_idx').on(t.connectionId),
    check('gmail_outbox_action_ck', sql`${t.action} in ('draft','send')`),
    check('gmail_outbox_state_ck', sql`${t.state} in ('drafted','sending','sent')`),
    pgPolicy('gmail_outbox_workspace', {
      for: 'all',
      to: 'retainer_app',
      using: sql`${t.workspaceId}=nullif(current_setting('app.workspace_id',true),'')::uuid`,
      withCheck: sql`${t.workspaceId}=nullif(current_setting('app.workspace_id',true),'')::uuid`,
    }),
  ],
).enableRLS();

/** An exact Person email added while Gmail is installed, with the history limit at that write. */
export const gmailContactAdditions = pgTable(
  'gmail_contact_additions',
  {
    id: id(),
    workspaceId: workspaceId(),
    recordId: uuid('record_id').notNull(),
    email: text('email').notNull(),
    createdAt: timestamptz('created_at').notNull().default(sql`clock_timestamp()`),
    historyDays: integer('history_days').notNull(),
  },
  (t) => [
    unique('gmail_contact_additions_workspace_id_uq').on(t.workspaceId, t.id),
    tenantFk(
      'gmail_contact_additions_record_fk',
      [t.workspaceId, t.recordId],
      [records.workspaceId, records.id],
    ),
    index('gmail_contact_additions_at_idx').on(t.workspaceId, t.createdAt, t.id),
    index('gmail_contact_additions_record_idx').on(t.workspaceId, t.recordId),
    pgPolicy('gmail_contact_additions_workspace', {
      for: 'all',
      to: 'retainer_app',
      using: sql`${t.workspaceId}=nullif(current_setting('app.workspace_id',true),'')::uuid`,
      withCheck: sql`${t.workspaceId}=nullif(current_setting('app.workspace_id',true),'')::uuid`,
    }),
  ],
).enableRLS();

/** Per-mailbox acknowledgements avoid skipping additions from concurrent Person writes. */
export const gmailContactScans = pgTable(
  'gmail_contact_scans',
  {
    workspaceId: workspaceId(),
    installationId: uuid('installation_id').notNull(),
    connectionId: uuid('connection_id').notNull(),
    additionId: uuid('addition_id').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.workspaceId, t.connectionId, t.additionId] }),
    foreignKey({
      name: 'gmail_contact_scans_connection_fk',
      columns: [t.workspaceId, t.installationId, t.connectionId],
      foreignColumns: [
        extensionConnections.workspaceId,
        extensionConnections.installationId,
        extensionConnections.id,
      ],
    }).onDelete('cascade'),
    tenantFk(
      'gmail_contact_scans_addition_fk',
      [t.workspaceId, t.additionId],
      [gmailContactAdditions.workspaceId, gmailContactAdditions.id],
    ),
    index('gmail_contact_scans_connection_idx').on(t.connectionId),
    index('gmail_contact_scans_addition_idx').on(t.workspaceId, t.additionId),
    pgPolicy('gmail_contact_scans_workspace', {
      for: 'all',
      to: 'retainer_app',
      using: sql`${t.workspaceId}=nullif(current_setting('app.workspace_id',true),'')::uuid`,
      withCheck: sql`${t.workspaceId}=nullif(current_setting('app.workspace_id',true),'')::uuid`,
    }),
  ],
).enableRLS();

export const sourceReceipts = pgTable(
  'source_receipts',
  {
    workspaceId: workspaceId(),
    itemId: uuid('item_id').notNull(),
    key: text('key').notNull(),
    contentDigest: text('content_digest').notNull(),
    response: jsonb('response').notNull(),
    projection: jsonb('projection'),
  },
  (t) => [
    primaryKey({ columns: [t.workspaceId, t.itemId, t.key] }),
    tenantFk(
      'source_receipts_item_fk',
      [t.workspaceId, t.itemId],
      [sourceItems.workspaceId, sourceItems.id],
    ),
    pgPolicy('source_receipts_workspace', {
      for: 'all',
      to: 'retainer_app',
      using: sql`${t.workspaceId}=nullif(current_setting('app.workspace_id',true),'')::uuid`,
      withCheck: sql`${t.workspaceId}=nullif(current_setting('app.workspace_id',true),'')::uuid`,
    }),
  ],
).enableRLS();

/** Allocated only at transaction end; a cursor can never pass an uncommitted lower position. */
export const changeCounters = pgTable(
  'change_counters',
  {
    workspaceId: workspaceId().primaryKey(),
    position: bigint('position', { mode: 'number' }).notNull().default(0),
    retainedAfter: bigint('retained_after', { mode: 'number' }).notNull().default(0),
  },
  (t) => [
    pgPolicy('change_counters_workspace', {
      for: 'all',
      to: 'retainer_app',
      using: sql`${t.workspaceId}=nullif(current_setting('app.workspace_id',true),'')::uuid`,
      withCheck: sql`${t.workspaceId}=nullif(current_setting('app.workspace_id',true),'')::uuid`,
    }),
  ],
).enableRLS();
export const recordChanges = pgTable(
  'record_changes',
  {
    workspaceId: workspaceId(),
    position: bigint('position', { mode: 'number' }).notNull(),
    /** Null only for a schema-level change, which names an object type and field keys. */
    recordId: uuid('record_id'),
    objectTypeId: uuid('object_type_id').notNull(),
    operation: text('operation').notNull(),
    fieldKeys: jsonb('field_keys').$type<string[]>().notNull(),
    relatedRecordIds: jsonb('related_record_ids').$type<string[]>().notNull().default([]),
    originInstallationId: uuid('origin_installation_id'),
    cause: jsonb('cause').$type<string[]>().notNull().default([]),
    /** Server-derived trigger hops; null means `cause.length` (see extension_jobs). */
    causeDepth: integer('cause_depth'),
    mergedIntoId: uuid('merged_into_id'),
    /** Server-derived writer for assignment watch delivery and catch-up. */
    writerJobId: uuid('writer_job_id'),
    /** On every change a merge made: the record it merged away. */
    mergedFromId: uuid('merged_from_id'),
    createdAt: timestamptz('created_at').notNull().default(sql`clock_timestamp()`),
  },
  (t) => [
    primaryKey({ columns: [t.workspaceId, t.position] }),
    index('record_changes_record_idx').on(t.workspaceId, t.recordId),
    index('record_changes_retention_idx').on(t.createdAt),
    check(
      'record_changes_operation',
      sql`${t.operation} in ('create','update','links','delete','merge','retract','supersede','review','schema')`,
    ),
    check('record_changes_schema_record', sql`(${t.operation}='schema')=(${t.recordId} is null)`),
    pgPolicy('record_changes_workspace', {
      for: 'all',
      to: 'retainer_app',
      using: sql`${t.workspaceId}=nullif(current_setting('app.workspace_id',true),'')::uuid`,
      withCheck: sql`${t.workspaceId}=nullif(current_setting('app.workspace_id',true),'')::uuid`,
    }),
  ],
).enableRLS();
export const changeDispatch = pgTable(
  'change_dispatch',
  {
    workspaceId: workspaceId(),
    installationId: uuid('installation_id').notNull(),
    generation: integer('generation').notNull(),
    position: bigint('position', { mode: 'number' }).notNull().default(0),
    triggerStarts: jsonb('trigger_starts').$type<Record<string, string>>().notNull().default({}),
    blockedCycles: integer('blocked_cycles').notNull().default(0),
  },
  (t) => [
    primaryKey({ columns: [t.workspaceId, t.installationId] }),
    tenantFk(
      'change_dispatch_install_fk',
      [t.workspaceId, t.installationId],
      [extensionInstallations.workspaceId, extensionInstallations.id],
    ),
    pgPolicy('change_dispatch_workspace', {
      for: 'all',
      to: 'retainer_app',
      using: sql`${t.workspaceId}=nullif(current_setting('app.workspace_id',true),'')::uuid`,
      withCheck: sql`${t.workspaceId}=nullif(current_setting('app.workspace_id',true),'')::uuid`,
    }),
  ],
).enableRLS();

/** Opaque subscription routing. Authentication still requires its one candidate's secret. */
export const webhookBindings = pgTable(
  'webhook_bindings',
  {
    id: id(),
    workspaceId: workspaceId(),
    installationId: uuid('installation_id').notNull(),
    registrationId: uuid('registration_id').notNull(),
    generation: integer('generation').notNull(),
    releaseDigest: text('release_digest').notNull(),
    sourceAccountId: uuid('source_account_id'),
    state: text('state').notNull().default('pending'),
    subscriptionId: text('subscription_id'),
    route: text('route').notNull(),
    secretName: text('secret_name').notNull(),
    accountHintHash: text('account_hint_hash'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    unique('webhook_bindings_ws_id_uq').on(t.workspaceId, t.id),
    check('webhook_bindings_state_ck', sql`${t.state} in ('pending','active','retired')`),
    check(
      'webhook_bindings_source_ck',
      sql`${t.state}<>'active' or ${t.sourceAccountId} is not null`,
    ),
    uniqueIndex('webhook_bindings_install_route_uq')
      .on(t.workspaceId, t.installationId, t.route)
      .where(sql`${t.state}<>'retired'`),
    uniqueIndex('webhook_bindings_account_uq')
      .on(t.registrationId, t.route, t.accountHintHash)
      .where(sql`${t.state}='active' and ${t.accountHintHash} is not null`),
    index('webhook_bindings_install_idx').on(t.workspaceId, t.installationId),
    index('webhook_bindings_source_idx').on(t.workspaceId, t.sourceAccountId),
    index('webhook_bindings_retention_idx')
      .on(t.updatedAt, t.workspaceId)
      .where(sql`${t.state}='retired'`),
    tenantFk(
      'webhook_bindings_install_fk',
      [t.workspaceId, t.installationId],
      [extensionInstallations.workspaceId, extensionInstallations.id],
    ),
    tenantFk(
      'webhook_bindings_account_fk',
      [t.workspaceId, t.sourceAccountId],
      [sourceAccounts.workspaceId, sourceAccounts.id],
    ),
    pgPolicy('webhook_bindings_workspace', {
      for: 'all',
      to: 'retainer_app',
      using: sql`${t.workspaceId}=nullif(current_setting('app.workspace_id',true),'')::uuid`,
      withCheck: sql`${t.workspaceId}=nullif(current_setting('app.workspace_id',true),'')::uuid`,
    }),
  ],
).enableRLS();
export const webhookReceipts = pgTable(
  'webhook_receipts',
  {
    workspaceId: workspaceId(),
    bindingId: uuid('binding_id').notNull(),
    deliveryHash: text('delivery_hash').notNull(),
    bodyDigest: text('body_digest').notNull(),
    evidence: jsonb('evidence'),
    sourceItemId: uuid('source_item_id').notNull(),
    jobId: uuid('job_id').notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ columns: [t.workspaceId, t.bindingId, t.deliveryHash] }),
    tenantFk(
      'webhook_receipts_binding_fk',
      [t.workspaceId, t.bindingId],
      [webhookBindings.workspaceId, webhookBindings.id],
    ),
    tenantFk(
      'webhook_receipts_source_fk',
      [t.workspaceId, t.sourceItemId],
      [sourceItems.workspaceId, sourceItems.id],
    ),
    tenantFk(
      'webhook_receipts_job_fk',
      [t.workspaceId, t.jobId],
      [extensionJobs.workspaceId, extensionJobs.id],
    ),
    index('webhook_receipts_job_idx').on(t.workspaceId, t.jobId),
    index('webhook_receipts_workspace_expiry_idx').on(t.workspaceId, t.createdAt),
    index('webhook_receipts_expiry_idx').on(t.createdAt, t.workspaceId),
    index('webhook_receipts_source_idx').on(t.workspaceId, t.sourceItemId),
    pgPolicy('webhook_receipts_workspace', {
      for: 'all',
      to: 'retainer_app',
      using: sql`${t.workspaceId}=nullif(current_setting('app.workspace_id',true),'')::uuid`,
      withCheck: sql`${t.workspaceId}=nullif(current_setting('app.workspace_id',true),'')::uuid`,
    }),
  ],
).enableRLS();
export const webhookRequestCounts = pgTable(
  'webhook_request_counts',
  {
    workspaceId: workspaceId(),
    bindingId: uuid('binding_id').notNull(),
    windowStart: timestamptz('window_start').notNull(),
    count: integer('count').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.workspaceId, t.bindingId] }),
    tenantFk(
      'webhook_counts_binding_fk',
      [t.workspaceId, t.bindingId],
      [webhookBindings.workspaceId, webhookBindings.id],
    ),
    pgPolicy('webhook_counts_workspace', {
      for: 'all',
      to: 'retainer_app',
      using: sql`${t.workspaceId}=nullif(current_setting('app.workspace_id',true),'')::uuid`,
      withCheck: sql`${t.workspaceId}=nullif(current_setting('app.workspace_id',true),'')::uuid`,
    }),
  ],
).enableRLS();

// The newest configure job owns the suggestion slot, even before its first save.
export const extensionSuggestions = pgTable(
  'extension_suggestions',
  {
    workspaceId: workspaceId(),
    installationId: uuid('installation_id').notNull(),
    releaseDigest: text('release_digest').notNull(),
    jobId: uuid('job_id').notNull(),
    reason: text('reason').notNull(),
    bindings: jsonb('bindings'),
    bindingReasons: jsonb('binding_reasons'),
    settings: jsonb('settings'),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ columns: [t.workspaceId, t.installationId, t.releaseDigest] }),
    foreignKey({
      columns: [t.workspaceId, t.installationId],
      foreignColumns: [extensionInstallations.workspaceId, extensionInstallations.id],
    }).onDelete('cascade'),
    pgPolicy('extension_suggestions_workspace', {
      for: 'all',
      to: 'retainer_app',
      using: sql`${t.workspaceId} = nullif(current_setting('app.workspace_id', true), '')::uuid`,
      withCheck: sql`${t.workspaceId} = nullif(current_setting('app.workspace_id', true), '')::uuid`,
    }),
  ],
).enableRLS();

export const extensionBindingProposals = pgTable(
  'extension_binding_proposals',
  {
    workspaceId: workspaceId(),
    releaseDigest: text('release_digest').notNull(),
    choices: jsonb('choices').notNull(),
    proposedBy: jsonb('proposed_by').$type<Actor>().notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ columns: [t.workspaceId, t.releaseDigest] }),
    pgPolicy('extension_binding_proposals_workspace', {
      for: 'all',
      to: 'retainer_app',
      using: sql`${t.workspaceId} = nullif(current_setting('app.workspace_id', true), '')::uuid`,
      withCheck: sql`${t.workspaceId} = nullif(current_setting('app.workspace_id', true), '')::uuid`,
    }),
  ],
).enableRLS();

/**
 * One row per model request Anthropic answered through the model proxy (model
 * calls spec 3.4). Counts only, never content. Every ID comes from the model
 * token, never from the extension. No foreign key to the installation, so a
 * month's use survives an uninstall and reinstall; rows go with the workspace.
 */
export const aiUsage = pgTable(
  'ai_usage',
  {
    /** Made by the proxy per request (a UUIDv7); a repeated report is a no-op. */
    id: id(),
    workspaceId: workspaceId(),
    kind: text('kind').notNull(),
    /** Extension attribution for direct calls and extension-owned agent steps. */
    installationId: uuid('installation_id'),
    registrationId: uuid('registration_id'),
    releaseDigest: text('release_digest'),
    functionId: uuid('function_id'),
    /** Extension invocation ID, or Jobs instance ID when kind is 'job'. */
    jobId: uuid('job_id'),
    attempt: integer('attempt').notNull(),
    /**
     * Workspace agent steps (agent spec §10.3): the session, its turn and the
     * step the runtime reported, and the person a chat works for. A repeated
     * report of one step is a no-op.
     */
    agentSessionId: uuid('agent_session_id'),
    agentTurnId: uuid('agent_turn_id'),
    agentStepId: text('agent_step_id'),
    userId: uuid('user_id'),
    /** The model named in the response, which can differ from the one requested. */
    model: text('model').notNull(),
    inputTokens: bigint('input_tokens', { mode: 'number' }).notNull(),
    outputTokens: bigint('output_tokens', { mode: 'number' }).notNull(),
    cacheReadTokens: bigint('cache_read_tokens', { mode: 'number' }).notNull(),
    cacheWriteTokens: bigint('cache_write_tokens', { mode: 'number' }).notNull(),
    /** The response's whole usage object: counts and short labels a price needs. */
    usage: jsonb('usage').notNull(),
    providerRequestId: text('provider_request_id'),
    /** The stream ended before its final event, so the output count is too low. */
    partial: boolean('partial').notNull(),
    customerConversationId: uuid('customer_conversation_id'),
    recordingId: uuid('recording_id'),
    createdAt: createdAt(),
  },
  (t) => [
    index('ai_usage_installation_idx').on(t.workspaceId, t.installationId, t.createdAt),
    index('ai_usage_created_idx').on(t.createdAt),
    check('ai_usage_kind', sql`${t.kind} in ('model', 'agent', 'voice_agent', 'notes', 'job')`),
    check(
      'ai_usage_caller',
      sql`(${t.kind} = 'notes')
        or (${t.kind} = 'voice_agent' and ${t.customerConversationId} is not null)
        or (${t.kind} = 'agent' and ${t.agentSessionId} is not null and ${t.agentStepId} is not null)
        or (${t.kind} = 'model' and ${t.installationId} is not null and ${t.registrationId} is not null
          and ${t.releaseDigest} is not null and ${t.functionId} is not null and ${t.jobId} is not null)
        or (${t.kind} = 'job' and ${t.jobId} is not null
          and num_nonnulls(${t.installationId}, ${t.registrationId}, ${t.releaseDigest}, ${t.functionId},
            ${t.agentSessionId}, ${t.agentTurnId}, ${t.agentStepId},
            ${t.userId}, ${t.customerConversationId}, ${t.recordingId}) = 0)`,
    ),
    uniqueIndex('ai_usage_agent_step_uq')
      .on(t.agentSessionId, t.agentStepId)
      .where(sql`${t.kind} = 'agent'`),
    index('ai_usage_conversation_idx')
      .on(t.workspaceId, t.customerConversationId)
      .where(sql`${t.customerConversationId} is not null`),
    check(
      'ai_usage_tokens',
      sql`${t.inputTokens} >= 0 and ${t.outputTokens} >= 0 and ${t.cacheReadTokens} >= 0 and ${t.cacheWriteTokens} >= 0`,
    ),
    pgPolicy('ai_usage_workspace', {
      for: 'all',
      to: 'retainer_app',
      using: sql`${t.workspaceId} = nullif(current_setting('app.workspace_id', true), '')::uuid`,
      withCheck: sql`${t.workspaceId} = nullif(current_setting('app.workspace_id', true), '')::uuid`,
    }),
  ],
).enableRLS();

/** Provider attempts live independently of usage and can outlast their parent run. */
export const modelCalls = pgTable(
  'model_calls',
  {
    /** Made by the proxy before it calls the provider; shared with `ai_usage.id`. */
    id: uuid('id').notNull().default(sql`uuidv7()`),
    workspaceId: workspaceId(),
    ownerKind: text('owner_kind').notNull(),
    /** When ownerKind is 'job', this identifies the job run. */
    ownerId: uuid('owner_id').notNull(),
    attempt: integer('attempt').notNull(),
    releaseDigest: text('release_digest'),
    functionId: uuid('function_id'),
    provider: text('provider').notNull(),
    requestedModel: text('requested_model'),
    returnedModel: text('returned_model'),
    providerRequestId: text('provider_request_id'),
    startedAt: timestamptz('started_at').notNull(),
    finishedAt: timestamptz('finished_at'),
    durationMs: integer('duration_ms'),
    outcome: text('outcome').notNull(),
    httpStatus: integer('http_status'),
    code: text('code'),
  },
  (t) => [
    primaryKey({ columns: [t.workspaceId, t.id] }),
    index('model_calls_retention_idx').on(t.startedAt),
    index('model_calls_owner_idx').on(t.workspaceId, t.ownerKind, t.ownerId, t.startedAt),
    check(
      'model_calls_owner_kind',
      sql`${t.ownerKind} in ('extension', 'notes')
        or (${t.ownerKind} = 'job' and num_nonnulls(${t.releaseDigest}, ${t.functionId}) = 0)`,
    ),
    check(
      'model_calls_outcome',
      sql`${t.outcome} in ('started', 'completed', 'provider_error', 'transport_error', 'stream_interrupted')`,
    ),
    check(
      'model_calls_finish',
      sql`(${t.outcome} = 'started' and ${t.finishedAt} is null and ${t.durationMs} is null)
      or (${t.outcome} <> 'started' and ${t.finishedAt} is not null and ${t.durationMs} >= 0)`,
    ),
    pgPolicy('model_calls_workspace', {
      to: 'retainer_app',
      for: 'all',
      using: sql`${t.workspaceId} = nullif(current_setting('app.workspace_id', true), '')::uuid`,
      withCheck: sql`${t.workspaceId} = nullif(current_setting('app.workspace_id', true), '')::uuid`,
    }),
  ],
).enableRLS();

const bytea = customType<{ data: Buffer }>({ dataType: () => 'bytea' });

/** Optional captured content. The API runtime can insert, but cannot read it. */
export const modelCallPayloads = pgTable(
  'model_call_payloads',
  {
    workspaceId: uuid('workspace_id').notNull(),
    callId: uuid('call_id').notNull(),
    requestBody: bytea('request_body').notNull(),
    responseBody: bytea('response_body').notNull(),
    requestTruncated: boolean('request_truncated').notNull(),
    responseTruncated: boolean('response_truncated').notNull(),
    responsePartial: boolean('response_partial').notNull(),
    expiresAt: timestamptz('expires_at').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.workspaceId, t.callId] }),
    tenantFk(
      'model_call_payloads_call_fk',
      [t.workspaceId, t.callId],
      [modelCalls.workspaceId, modelCalls.id],
    ),
    index('model_call_payloads_expiry_idx').on(t.expiresAt),
    check(
      'model_call_payloads_size',
      sql`octet_length(${t.requestBody}) <= 32768 and octet_length(${t.responseBody}) <= 32768`,
    ),
    pgPolicy('model_call_payloads_insert', {
      to: 'retainer_app',
      for: 'insert',
      withCheck: sql`${t.workspaceId} = nullif(current_setting('app.workspace_id', true), '')::uuid`,
    }),
  ],
).enableRLS();

const tenantPolicy = (name: string, column: AnyPgColumn) =>
  pgPolicy(name, {
    for: 'all',
    to: 'retainer_app',
    using: sql`${column} = nullif(current_setting('app.workspace_id', true), '')::uuid`,
    withCheck: sql`${column} = nullif(current_setting('app.workspace_id', true), '')::uuid`,
  });

/** First-party build and use signals. Only identifiers and coarse states. */
export const featureActivity = pgTable(
  'feature_activity',
  {
    workspaceId: workspaceId(),
    feature: text('feature').notNull(),
    event: text('event').notNull(),
    eventKey: text('event_key').notNull(),
    chatId: uuid('chat_id'),
    targetId: uuid('target_id'),
    actorId: text('actor_id'),
    hasIssues: boolean('has_issues').notNull().default(false),
    createdAt: timestamptz('created_at').notNull().default(sql`clock_timestamp()`),
  },
  (t) => [
    primaryKey({ columns: [t.workspaceId, t.feature, t.event, t.eventKey] }),
    index('feature_activity_date_idx').on(t.createdAt, t.workspaceId),
    index('feature_activity_target_idx').on(
      t.workspaceId,
      t.feature,
      t.event,
      t.targetId,
      t.createdAt,
    ),
    tenantPolicy('feature_activity_workspace', t.workspaceId),
  ],
).enableRLS();

/**
 * An agent's request to delete records, waiting for a person's decision in the
 * review inbox. A request whose records are all gone leaves the inbox by itself.
 */
export const deletionRequests = pgTable(
  'deletion_requests',
  {
    id: id(),
    workspaceId: workspaceId(),
    recordIds: uuid('record_ids').array().notNull(),
    reason: text('reason').notNull(),
    /** Hash of the records and everything deleted with them when the request was made. */
    fingerprint: text('fingerprint').notNull(),
    status: text('status')
      .$type<'pending' | 'approved' | 'declined'>()
      .notNull()
      .default('pending'),
    requestedBy: jsonb('requested_by').$type<Actor>().notNull(),
    decidedBy: jsonb('decided_by').$type<Actor>(),
    createdAt: createdAt(),
    decidedAt: timestamptz('decided_at'),
  },
  (t) => [
    index('deletion_requests_status_idx').on(t.workspaceId, t.status, t.createdAt),
    tenantPolicy('deletion_requests_workspace', t.workspaceId),
  ],
).enableRLS();

/** Job model calls reserved per workspace and UTC day. */
export const jobModelDays = pgTable(
  'job_model_days',
  {
    workspaceId: workspaceId(),
    day: date('day').notNull(),
    count: integer('count').notNull().default(0),
  },
  (t) => [
    primaryKey({ columns: [t.workspaceId, t.day] }),
    check('job_model_days_count', sql`${t.count} >= 0`),
    tenantPolicy('job_model_days_workspace', t.workspaceId),
  ],
).enableRLS();

/**
 * A workspace agent session (agent spec §5.1): a chat a person opens, or
 * later a task code hands the agent. Its tools and system blocks are pinned
 * when it is created (§3.5, §8.3); its history lives in Mastra's tables in
 * the `mastra` schema, keyed by this ID.
 */
export const agentSessions = pgTable(
  'agent_sessions',
  {
    id: id(),
    workspaceId: workspaceId(),
    kind: text('kind').notNull(),
    client: text('client').$type<'web' | 'cli' | 'whatsapp' | 'task'>(),
    accessKind: text('access_kind').$type<'ordinary' | 'staff'>().notNull().default('ordinary'),
    /** Who the session belongs to: `user:<id>` for a person, `key:<actor id>` in key mode. */
    owner: text('owner').notNull(),
    /** The person a chat works for, whose `me` memory it reaches. Null in key mode. */
    personId: uuid('person_id'),
    automationPlanIds: uuid('automation_plan_ids').array().notNull().default([]),
    automationVoiceIds: uuid('automation_voice_ids').array().notNull().default([]),
    /** The page a chat was opened beside. No foreign key: the chat outlives it. */
    pageId: uuid('page_id'),
    title: text('title').notNull().default(''),
    status: text('status').notNull().default('open'),
    /** The pinned tool definitions, in order, as the runtime builds them. */
    tools: jsonb('tools').notNull(),
    /** Pinned extension tool names to the installation and tool they call. */
    extensionTools: jsonb('extension_tools')
      .$type<Record<string, { registrationId: string; tool: string }>>()
      .notNull()
      .default({}),
    /** The system prompt blocks, pinned so the prompt cache and thinking stay valid. */
    systemBlocks: jsonb('system_blocks').$type<string[]>().notNull(),
    /** The workspace date (YYYY-MM-DD) the last turn told the agent. */
    lastDate: text('last_date'),
    /** The claim generation: each claim takes the next one (§6.3). */
    generation: integer('generation').notNull().default(0),
    limits: jsonb('limits').$type<Record<string, number>>().notNull(),
    createdAt: createdAt(),
    lastActiveAt: timestamptz('last_active_at').notNull().defaultNow(),
  },
  (t) => [
    unique('agent_sessions_ws_id_uq').on(t.workspaceId, t.id),
    index('agent_sessions_owner_idx').on(t.workspaceId, t.owner, t.lastActiveAt),
    check(
      'agent_sessions_client',
      sql`(${t.client} is null or (${t.kind} = 'chat' and ${t.client} in ('web', 'cli', 'whatsapp')) or (${t.kind} = 'task' and ${t.client} = 'task'))`,
    ),
    check('agent_sessions_kind', sql`${t.kind} in ('chat', 'task')`),
    check(
      'agent_sessions_access_kind',
      sql`${t.accessKind} = 'ordinary' or (${t.accessKind} = 'staff' and ${t.kind} = 'chat' and ${t.client} is not distinct from 'web' and ${t.personId} is null)`,
    ),
    check('agent_sessions_status', sql`${t.status} in ('open', 'deleted')`),
    tenantPolicy('agent_sessions_workspace', t.workspaceId),
  ],
).enableRLS();

/** Saved workspace dashboards. Programs refer to stable object and field keys. */
export const dashboards = pgTable(
  'dashboards',
  {
    id: id(),
    workspaceId: workspaceId(),
    name: text('name').notNull(),
    program: text('program').notNull(),
    visibility: text('visibility').$type<'private' | 'workspace'>().notNull().default('private'),
    position: doublePrecision('position').notNull().default(0),
    chatId: uuid('chat_id'),
    createdBy: jsonb('created_by').$type<Actor>().notNull(),
    updatedBy: jsonb('updated_by').$type<Actor>().notNull(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    // PostgreSQL limits SET NULL to chat_id in the companion migration.
    foreignKey({
      name: 'dashboards_chat_fk',
      columns: [t.workspaceId, t.chatId],
      foreignColumns: [agentSessions.workspaceId, agentSessions.id],
    }).onDelete('set null'),
    check('dashboards_visibility', sql`${t.visibility} in ('workspace', 'private')`),
    index('dashboards_workspace_position_idx').on(t.workspaceId, t.position),
    index('dashboards_chat_idx').on(t.chatId),
    tenantPolicy('dashboards_workspace', t.workspaceId),
  ],
).enableRLS();

/** How the last change to a view or dashboard is undone, for 30 days (agent-trust spec 6). */
export const savedItemUndos = pgTable(
  'saved_item_undos',
  {
    id: id(),
    workspaceId: workspaceId(),
    kind: text('kind').notNull(),
    itemId: uuid('item_id').notNull(),
    name: text('name').notNull(),
    /** The item's row before the change; null when the change created it. */
    before: jsonb('before'),
    /** The item's updated_at after the change; null when the change deleted it. */
    after: timestamptz('after'),
    actor: jsonb('actor').$type<Actor>().notNull(),
    /** The person whose agent made the change, for Home. */
    personId: uuid('person_id').references(() => users.id, { onDelete: 'set null' }),
    createdAt: createdAt(),
    undoneAt: timestamptz('undone_at'),
  },
  (t) => [
    check('saved_item_undos_kind', sql`${t.kind} in ('view', 'dashboard')`),
    uniqueIndex('saved_item_undos_item_idx').on(t.workspaceId, t.kind, t.itemId),
    index('saved_item_undos_created_idx').on(t.workspaceId, t.createdAt),
    index('saved_item_undos_person_idx').on(t.personId),
    tenantPolicy('saved_item_undos_workspace', t.workspaceId),
  ],
).enableRLS();

/**
 * One claimed turn of a session (§6.3): its lease, its credential's hash and
 * what it used. IDs and counts only, never content.
 */
export const agentTurns = pgTable(
  'agent_turns',
  {
    id: id(),
    workspaceId: workspaceId(),
    sessionId: uuid('session_id').notNull(),
    generation: integer('generation').notNull(),
    status: text('status').notNull().default('running'),
    /** The Mastra run ID the claim issued, so the erasure can find the run's rows. */
    runId: uuid('run_id').notNull(),
    /**
     * The ID the claim issued for the person's message, which the runtime saves it
     * under (§6.2), so the chat read can place this turn's ending after its messages.
     */
    messageId: uuid('message_id'),
    /** SHA-256 of the turn token's secret. */
    tokenHash: text('token_hash').notNull(),
    /** The credential that minted the turn, re-checked on every call (§7.3). */
    access: jsonb('access').notNull(),
    claimedAt: timestamptz('claimed_at').notNull().defaultNow(),
    deadline: timestamptz('deadline').notNull(),
    /** The runtime closed its side: it saves nothing more (§6.3). */
    stoppedAt: timestamptz('stopped_at'),
    finishedAt: timestamptz('finished_at'),
    /** The hosted writer lease the claim took for the agent function's build (§10.2). */
    leaseId: uuid('lease_id'),
    leaseBuild: text('lease_build'),
    steps: integer('steps').notNull().default(0),
    toolCalls: integer('tool_calls').notNull().default(0),
    webSearches: integer('web_searches').notNull().default(0),
    inputTokens: bigint('input_tokens', { mode: 'number' }).notNull().default(0),
    outputTokens: bigint('output_tokens', { mode: 'number' }).notNull().default(0),
    cacheReadTokens: bigint('cache_read_tokens', { mode: 'number' }).notNull().default(0),
    cacheWriteTokens: bigint('cache_write_tokens', { mode: 'number' }).notNull().default(0),
    errorCode: text('error_code'),
    durationMs: integer('duration_ms'),
  },
  (t) => [
    unique('agent_turns_ws_id_uq').on(t.workspaceId, t.id),
    unique('agent_turns_generation_uq').on(t.sessionId, t.generation),
    tenantFk(
      'agent_turns_session_fk',
      [t.workspaceId, t.sessionId],
      [agentSessions.workspaceId, agentSessions.id],
    ),
    index('agent_turns_workspace_idx').on(t.workspaceId),
    index('agent_turns_run_idx').on(t.runId),
    index('agent_turns_open_idx')
      .on(t.deadline)
      .where(sql`${t.status} = 'running' or ${t.stoppedAt} is null`),
    check(
      'agent_turns_status',
      sql`${t.status} in ('running', 'completed', 'refused', 'incomplete', 'context_limit_reached', 'model_unavailable', 'history_rejected', 'limit_reached', 'cancelled', 'timed_out', 'failed')`,
    ),
    tenantPolicy('agent_turns_workspace', t.workspaceId),
  ],
).enableRLS();

/**
 * A client's credential for a chat's stream (§7.3): it can start a turn on
 * one chat and nothing else. Only its hash is kept; it lasts 15 minutes.
 */
export const agentStreamTokens = pgTable(
  'agent_stream_tokens',
  {
    id: id(),
    workspaceId: workspaceId(),
    sessionId: uuid('session_id').notNull(),
    tokenHash: text('token_hash').notNull(),
    /** The credential it was minted from (a person's session, the CLI login or a key). */
    access: jsonb('access').notNull(),
    expiresAt: timestamptz('expires_at').notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    tenantFk(
      'agent_stream_tokens_session_fk',
      [t.workspaceId, t.sessionId],
      [agentSessions.workspaceId, agentSessions.id],
    ),
    index('agent_stream_tokens_session_idx').on(t.workspaceId, t.sessionId),
    index('agent_stream_tokens_expiry_idx').on(t.expiresAt),
    tenantPolicy('agent_stream_tokens_workspace', t.workspaceId),
  ],
).enableRLS();

/** Agent steps per UTC day, for the workspace (`workspace`) and each owner (§10.1). */
export const agentDays = pgTable(
  'agent_days',
  {
    workspaceId: workspaceId(),
    day: date('day').notNull(),
    subject: text('subject').notNull(),
    steps: integer('steps').notNull().default(0),
  },
  (t) => [
    primaryKey({ columns: [t.workspaceId, t.day, t.subject] }),
    check('agent_days_steps', sql`${t.steps} >= 0`),
    tenantPolicy('agent_days_workspace', t.workspaceId),
  ],
).enableRLS();

/**
 * An agent task (agent spec §9): the job side of a `task` session. Code
 * hands the agent instructions (pinned as the session's second system
 * block), input and an answer shape; its caller waits, parked, for the
 * answer. The table is also the tasks' queue: one job per delivery, a job
 * token's hash, attempts. `input` and `answer` may hold CRM content: the
 * input goes once the task ends, the answer once it reaches its caller.
 */
export const agentTasks = pgTable(
  'agent_tasks',
  {
    sessionId: uuid('session_id').primaryKey(),
    workspaceId: workspaceId(),
    /** Idempotency key scoped to the workspace and derived from the parent. */
    taskKey: text('task_key').notNull(),
    callerKind: text('caller_kind').notNull(),
    /** An extension caller: the invocation's job, and its installation. */
    extensionJobId: uuid('extension_job_id'),
    installationId: uuid('installation_id'),
    /** A Jobs caller: the action's batch and the dispatch this task can complete. */
    jobActionId: uuid('job_action_id'),
    jobRunId: uuid('job_run_id'),
    jobFence: bigint('job_fence', { mode: 'bigint' }),
    jobDispatchNonce: uuid('job_dispatch_nonce'),
    /** The caller's mode: `run` and `test` write; `dry` reports writes and calls no tool. */
    mode: text('mode').notNull(),
    /** `staged` (an extension's, until its invocation waits), `queued`, `running`, `completed`, `failed`, `cancelled`. */
    state: text('state').notNull(),
    /** The tool groups granted (§9.4), as the caller asked for them. */
    toolGroups: jsonb('tool_groups').$type<string[]>().notNull(),
    outputSchema: jsonb('output_schema').notNull(),
    input: jsonb('input'),
    answer: jsonb('answer'),
    code: text('code'),
    /** The parent's cause chain and hops, which the task's writes and tool jobs keep (§7.2). */
    cause: jsonb('cause').$type<string[]>().notNull().default([]),
    causeDepth: integer('cause_depth').notNull().default(0),
    /** Deliveries of the task's job (§9.3); the queue's retry limit bounds them. */
    attempts: integer('attempts').notNull().default(0),
    availableAt: timestamptz('available_at').notNull().defaultNow(),
    /** Before the parent's expiry, less a margin: no answer arrives for a run already gone (§9.2). */
    expiresAt: timestamptz('expires_at').notNull(),
    /** SHA-256 of the current delivery's job token, which the runtime trades for a turn. */
    jobTokenHash: text('job_token_hash'),
    /** When the current delivery may be handed out again if its runtime never claimed or closed. */
    leaseUntil: timestamptz('lease_until'),
    /** The schema repair turn was used (§9.3). */
    repaired: boolean('repaired').notNull().default(false),
    createdAt: createdAt(),
    finishedAt: timestamptz('finished_at'),
  },
  (t) => [
    unique('agent_tasks_ws_session_uq').on(t.workspaceId, t.sessionId),
    unique('agent_tasks_key_uq').on(t.workspaceId, t.taskKey),
    foreignKey({
      name: 'agent_tasks_session_fk',
      columns: [t.workspaceId, t.sessionId],
      foreignColumns: [agentSessions.workspaceId, agentSessions.id],
    }).onDelete('cascade'),
    // Agent calls use batch intents. Their action's first run is immutable across fences.
    foreignKey({
      name: 'agent_tasks_job_action_fk',
      columns: [t.workspaceId, t.jobRunId, t.jobActionId],
      foreignColumns: [jobActions.workspaceId, jobActions.firstRunId, jobActions.id],
    }).onDelete('cascade'),
    unique('agent_tasks_job_dispatch_uq').on(t.workspaceId, t.jobRunId, t.jobActionId, t.jobFence),
    index('agent_tasks_due_idx').on(t.availableAt).where(sql`${t.state} in ('queued', 'running')`),
    index('agent_tasks_job_idx').on(t.workspaceId, t.extensionJobId),
    check('agent_tasks_caller_kind', sql`${t.callerKind} in ('extension', 'job')`),
    check(
      'agent_tasks_caller',
      sql`(
        ${t.jobActionId} is null and ${t.jobRunId} is null
        and ${t.jobFence} is null and ${t.jobDispatchNonce} is null
          and ((${t.callerKind} = 'extension' and ${t.extensionJobId} is not null and ${t.installationId} is not null))
      ) or (
        ${t.callerKind} = 'job' and ${t.mode} = 'run'
        and ${t.jobActionId} is not null and ${t.jobRunId} is not null
        and ${t.jobFence} is not null and ${t.jobFence} > 0 and ${t.jobDispatchNonce} is not null
        and ${t.extensionJobId} is null and ${t.installationId} is null
      )`,
    ),
    check('agent_tasks_mode', sql`${t.mode} in ('run', 'test', 'dry')`),
    check(
      'agent_tasks_state',
      sql`${t.state} in ('staged', 'queued', 'running', 'completed', 'failed', 'cancelled')`,
    ),
    tenantPolicy('agent_tasks_workspace', t.workspaceId),
  ],
).enableRLS();

/** Immutable definitions for agent builds; the series root carries its keep receipt. */
export const featureBuildDrafts = pgTable(
  'feature_build_drafts',
  {
    id: id(),
    workspaceId: workspaceId(),
    chatId: uuid('chat_id'),
    seriesId: uuid('series_id').notNull(),
    feature: text('feature').notNull(),
    reviewScope: text('review_scope').notNull(),
    preparingActor: jsonb('preparing_actor').$type<Actor>().notNull(),
    title: text('title').notNull(),
    definition: jsonb('definition'),
    target: jsonb('target'),
    receipt: jsonb('receipt'),
    createdAt: timestamptz('created_at').notNull().default(sql`clock_timestamp()`),
    expiresAt: timestamptz('expires_at').notNull(),
  },
  (t) => [
    unique('feature_build_drafts_ws_id_uq').on(t.workspaceId, t.id),
    tenantFk(
      'feature_build_drafts_chat_fk',
      [t.workspaceId, t.chatId],
      [agentSessions.workspaceId, agentSessions.id],
    ).onDelete('cascade'),
    tenantFk(
      'feature_build_drafts_series_fk',
      [t.workspaceId, t.seriesId],
      [t.workspaceId, t.id],
    ).onDelete('cascade'),
    index('feature_build_drafts_series_idx').on(t.workspaceId, t.seriesId),
    index('feature_build_drafts_chat_idx').on(t.workspaceId, t.chatId),
    index('feature_build_drafts_expiry_idx').on(t.expiresAt).where(sql`${t.chatId} is null`),
    tenantPolicy('feature_build_drafts_workspace', t.workspaceId),
  ],
).enableRLS();

/** Scheduled time projected from calendar entry assertions. */
export const calendarEntries = pgTable(
  'calendar_entries',
  {
    workspaceId: workspaceId(),
    recordId: uuid('record_id').primaryKey(),
    startsAt: timestamptz('starts_at').notNull(),
    endsAt: timestamptz('ends_at').notNull(),
    status: text('status').notNull(),
    showAs: text('show_as').notNull(),
  },
  (t) => [
    jobFenceRecord(t.recordId),
    unique('calendar_entries_tenant_uq').on(t.workspaceId, t.recordId),
    tenantFk(
      'calendar_entries_record_fk',
      [t.workspaceId, t.recordId],
      [records.workspaceId, records.id],
    ),
    check('calendar_entries_interval', sql`${t.endsAt} >= ${t.startsAt}`),
    index('calendar_entries_interval_idx').on(t.workspaceId, t.startsAt, t.endsAt),
    tenantPolicy('calendar_entries_workspace', t.workspaceId),
  ],
).enableRLS();

export const calendars = pgTable(
  'calendars',
  {
    id: id(),
    workspaceId: workspaceId(),
    kind: text('kind').notNull(),
    ownerId: text('owner_id'),
    ownerEmail: text('owner_email'),
    recordId: uuid('record_id'),
    name: text('name').notNull(),
    timeZone: text('time_zone'),
    installationId: uuid('installation_id').notNull(),
    connectionId: uuid('connection_id'),
    sourceAccountId: uuid('source_account_id'),
    resourceKey: text('resource_key'),
    syncInterval: integer('sync_interval'),
    syncedAt: timestamptz('synced_at'),
    coveredFrom: timestamptz('covered_from'),
    coveredTo: timestamptz('covered_to'),
    state: text('state').notNull(),
    observation: bigint('observation', { mode: 'number' }).notNull().default(0),
    completedObservation: bigint('completed_observation', { mode: 'number' }).notNull().default(0),
    /** Bumped whenever the member's source choices or the provider's list change (calendars spec 5.7). */
    sourcesRevision: integer('sources_revision').notNull().default(1),
    /** Whether the provider could list every source, or only the primary. */
    sourcesListed: boolean('sources_listed').notNull().default(false),
  },
  (t) => [
    unique('calendars_tenant_uq').on(t.workspaceId, t.id),
    unique('calendars_resource_uq').on(t.workspaceId, t.installationId, t.resourceKey),
    unique('calendars_account_uq').on(
      t.workspaceId,
      t.installationId,
      t.ownerId,
      t.sourceAccountId,
    ),
    tenantFk(
      'calendars_installation_fk',
      [t.workspaceId, t.installationId],
      [extensionInstallations.workspaceId, extensionInstallations.id],
    ),
    foreignKey({
      name: 'calendars_connection_fk',
      columns: [t.workspaceId, t.installationId, t.connectionId],
      foreignColumns: [
        extensionConnections.workspaceId,
        extensionConnections.installationId,
        extensionConnections.id,
      ],
    }).onDelete('cascade'),
    tenantFk(
      'calendars_source_account_fk',
      [t.workspaceId, t.sourceAccountId],
      [sourceAccounts.workspaceId, sourceAccounts.id],
    ),
    index('calendars_connection_idx').on(t.connectionId),
    index('calendars_account_idx').on(t.sourceAccountId),
    index('calendars_record_idx').on(t.recordId),
    index('calendars_member_idx').on(t.workspaceId, t.ownerId),
    check('calendars_state', sql`${t.state} in ('syncing','active','disconnected')`),
    check(
      'calendars_shape',
      sql`(
    ${t.kind}='member' and ${t.ownerId} is not null and ${t.ownerEmail} is not null and
      ${t.connectionId} is not null and ${t.sourceAccountId} is not null and ${t.syncInterval} > 0
    ) or (${t.kind}='resource' and ${t.ownerId} is null and ${t.connectionId} is null and ${t.resourceKey} is not null)`,
    ),
    tenantPolicy('calendars_workspace', t.workspaceId),
  ],
).enableRLS();

/** A provider calendar inside a member calendar, and the member's choice for it (calendars spec 5.7). */
export const calendarSources = pgTable(
  'calendar_sources',
  {
    workspaceId: workspaceId(),
    calendarId: uuid('calendar_id').notNull(),
    key: text('key').notNull(),
    name: text('name').notNull(),
    isPrimary: boolean('is_primary').notNull().default(false),
    mode: text('mode').notNull(),
    position: integer('position').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.calendarId, t.key] }),
    tenantFk(
      'calendar_sources_calendar_fk',
      [t.workspaceId, t.calendarId],
      [calendars.workspaceId, calendars.id],
    ),
    uniqueIndex('calendar_sources_primary_uq').on(t.calendarId).where(sql`${t.isPrimary}`),
    index('calendar_sources_workspace_idx').on(t.workspaceId, t.calendarId),
    check('calendar_sources_mode', sql`${t.mode} in ('import','busy','off')`),
    tenantPolicy('calendar_sources_workspace', t.workspaceId),
  ],
).enableRLS();

/** Identity survives local deletion and physical record erasure. */
export const calendarMeetings = pgTable(
  'calendar_meetings',
  {
    workspaceId: workspaceId(),
    key: text('key').notNull(),
    recordId: uuid('record_id'),
    suppressed: boolean('suppressed').notNull().default(false),
    private: boolean('private').notNull().default(false),
  },
  (t) => [
    primaryKey({ columns: [t.workspaceId, t.key] }),
    unique('calendar_meetings_record_uq').on(t.recordId),
    tenantPolicy('calendar_meetings_workspace', t.workspaceId),
  ],
).enableRLS();

export const calendarCopies = pgTable(
  'calendar_copies',
  {
    workspaceId: workspaceId(),
    calendarId: uuid('calendar_id').notNull(),
    sourceItemId: text('source_item_id').notNull(),
    /** The source's key (calendars spec 5.7); null for the primary source. */
    source: text('source'),
    meetingKey: text('meeting_key'),
    observation: bigint('observation', { mode: 'number' }).notNull(),
    providerUpdatedAt: timestamptz('provider_updated_at'),
    seenAt: timestamptz('seen_at').notNull(),
    startsAt: timestamptz('starts_at'),
    endsAt: timestamptz('ends_at'),
    state: text('state').notNull(),
    authority: boolean('authority').notNull().default(false),
    response: text('response'),
    details: jsonb('details'),
  },
  (t) => [
    primaryKey({ columns: [t.calendarId, t.sourceItemId] }),
    tenantFk(
      'calendar_copies_calendar_fk',
      [t.workspaceId, t.calendarId],
      [calendars.workspaceId, calendars.id],
    ),
    index('calendar_copies_meeting_idx').on(t.workspaceId, t.meetingKey),
    index('calendar_copies_window_idx').on(t.calendarId, t.startsAt, t.endsAt),
    check(
      'calendar_copies_state',
      sql`${t.state} in ('live','frozen','busy','withdrawn','cancelled','private','unmatched')`,
    ),
    tenantPolicy('calendar_copies_workspace', t.workspaceId),
  ],
).enableRLS();

export const calendarBusy = pgTable(
  'calendar_busy',
  {
    workspaceId: workspaceId(),
    calendarId: uuid('calendar_id').notNull(),
    sourceItemId: text('source_item_id').notNull(),
    startsAt: timestamptz('starts_at').notNull(),
    endsAt: timestamptz('ends_at').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.calendarId, t.sourceItemId] }),
    tenantFk(
      'calendar_busy_calendar_fk',
      [t.workspaceId, t.calendarId],
      [calendars.workspaceId, calendars.id],
    ),
    index('calendar_busy_window_idx').on(t.calendarId, t.startsAt, t.endsAt),
    index('calendar_busy_workspace_idx').on(t.workspaceId),
    tenantPolicy('calendar_busy_workspace', t.workspaceId),
  ],
).enableRLS();

export const calendarEntryCalendars = pgTable(
  'calendar_entry_calendars',
  {
    workspaceId: workspaceId(),
    calendarId: uuid('calendar_id').notNull(),
    recordId: uuid('record_id').notNull(),
    response: text('response'),
  },
  (t) => [
    jobFenceRecord(t.recordId),
    primaryKey({ columns: [t.calendarId, t.recordId] }),
    tenantFk(
      'calendar_entry_calendars_calendar_fk',
      [t.workspaceId, t.calendarId],
      [calendars.workspaceId, calendars.id],
    ),
    tenantFk(
      'calendar_entry_calendars_entry_fk',
      [t.workspaceId, t.recordId],
      [calendarEntries.workspaceId, calendarEntries.recordId],
    ),
    index('calendar_entry_calendars_entry_idx').on(t.workspaceId, t.recordId),
    tenantPolicy('calendar_entry_calendars_workspace', t.workspaceId),
  ],
).enableRLS();

export const calendarObservations = pgTable(
  'calendar_observations',
  {
    workspaceId: workspaceId(),
    calendarId: uuid('calendar_id').notNull(),
    token: bigint('token', { mode: 'number' }).notNull(),
    generation: integer('generation').notNull(),
    from: timestamptz('covered_from'),
    to: timestamptz('covered_to'),
    closedAt: timestamptz('closed_at'),
  },
  (t) => [
    primaryKey({ columns: [t.calendarId, t.token] }),
    tenantFk(
      'calendar_observations_calendar_fk',
      [t.workspaceId, t.calendarId],
      [calendars.workspaceId, calendars.id],
    ),
    index('calendar_observations_workspace_idx').on(t.workspaceId),
    tenantPolicy('calendar_observations_workspace', t.workspaceId),
  ],
).enableRLS();

export const whatsappConnections = pgTable(
  'whatsapp_connections',
  {
    id: id(),
    workspaceId: workspaceId(),
    createdBy: jsonb('created_by').$type<Actor>().notNull(),
    state: text('state').notNull(),
    history: boolean('history').notNull(),
    expiresAt: timestamptz('expires_at').notNull(),
    installationId: uuid('installation_id'),
    extensionGeneration: integer('extension_generation'),
    callbackId: uuid('callback_id'),
    customer: text('customer'),
    setupLink: text('setup_link'),
    project: text('project'),
    phoneId: text('phone_id'),
    business: text('business'),
    webhook: text('webhook'),
    activeAt: timestamptz('active_at'),
    replies: boolean('replies').notNull().default(false),
    nextScan: timestamptz('next_scan'),
    scan: jsonb('scan'),
    cleanupRequested: timestamptz('cleanup_requested'),
    cleanupConfirmed: timestamptz('cleanup_confirmed'),
    createdAt: createdAt(),
  },
  (t) => [
    index('whatsapp_connections_installation_idx').on(t.workspaceId, t.installationId),
    tenantPolicy('whatsapp_connections_workspace', t.workspaceId),
    tenantFk(
      'whatsapp_installation_fk',
      [t.workspaceId, t.installationId],
      [extensionInstallations.workspaceId, extensionInstallations.id],
    ),

    uniqueIndex('whatsapp_current_connection')
      .on(t.workspaceId)
      .where(sql`${t.state} in ('setup','verified','binding','active','attention')`),
  ],
).enableRLS();

/** Exact provider identities for operator cleanup of purged, unapproved signups. */
export const whatsappSignupCleanups = pgTable('whatsapp_signup_cleanups', {
  attemptId: uuid('attempt_id').primaryKey(),
  customer: text('customer'),
  setupLink: text('setup_link'),
  phoneId: text('phone_id'),
  numberHash: text('number_hash'),
}).enableRLS();

/** A purged workspace cannot free a number whose provider cleanup was unconfirmed. */
export const whatsappNumberClaims = pgTable(
  'whatsapp_number_claims',
  {
    numberHash: text('number_hash').primaryKey(),
    workspaceId: uuid('workspace_id').references(() => workspaces.id, { onDelete: 'set null' }),
    connectionId: uuid('connection_id').references(() => whatsappConnections.id, {
      onDelete: 'set null',
    }),
  },
  (t) => [
    tenantPolicy('whatsapp_number_claims_workspace', t.workspaceId),
    unique('whatsapp_number_claim_connection').on(t.connectionId),
    index('whatsapp_number_claim_workspace').on(t.workspaceId),
  ],
).enableRLS();

/** The address name each workspace holds on the inbox domain (docs/specs/extensions-resend-inbox.md §11). */
export const resendInboxAddresses = pgTable(
  'resend_inbox_addresses',
  {
    workspaceId: uuid('workspace_id')
      .primaryKey()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    name: text('name').notNull().unique('resend_inbox_addresses_name'),
    domain: text('domain').notNull(),
  },
  (t) => [tenantPolicy('resend_inbox_addresses_workspace', t.workspaceId)],
).enableRLS();

/** Address checks one person made in the current minute, one row each. */
export const resendInboxAddressChecks = pgTable(
  'resend_inbox_address_checks',
  {
    workspaceId: workspaceId(),
    actorId: text('actor_id').notNull(),
    windowStart: timestamptz('window_start').notNull(),
    count: integer('count').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.workspaceId, t.actorId] }),
    tenantPolicy('resend_inbox_address_checks_workspace', t.workspaceId),
  ],
).enableRLS();

export const whatsappPhonePeriods = pgTable(
  'whatsapp_phone_periods',
  {
    id: id(),
    workspaceId: workspaceId(),
    phone: text('phone').notNull(),
    person: uuid('person').notNull(),
    began: timestamptz('began').notNull(),
    ended: timestamptz('ended'),
  },
  (t) => [
    index('whatsapp_phone_periods_workspace_idx').on(t.workspaceId, t.phone),
    tenantPolicy('whatsapp_phone_periods_workspace', t.workspaceId),

    uniqueIndex('whatsapp_current_phone_period')
      .on(t.workspaceId, t.phone)
      .where(sql`${t.ended} is null`),
  ],
).enableRLS();

export const whatsappThreads = pgTable(
  'whatsapp_threads',
  {
    id: id(),
    workspaceId: workspaceId(),
    business: text('business').notNull(),
    recipient: text('recipient').notNull(),
    period: uuid('period').notNull(),
    person: uuid('person').notNull(),
  },
  (t) => [
    tenantPolicy('whatsapp_threads_workspace', t.workspaceId),
    unique('whatsapp_thread_association').on(t.workspaceId, t.business, t.period),
  ],
).enableRLS();

export const whatsappMessages = pgTable(
  'whatsapp_messages',
  {
    workspaceId: workspaceId(),
    business: text('business').notNull(),
    messageId: text('message_id').notNull(),
    eventId: uuid('event_id').notNull().unique(),
    thread: uuid('thread').notNull(),
    direction: text('direction').notNull(),
    origin: text('origin').notNull(),
    occurredAt: timestamptz('occurred_at').notNull(),
  },
  (t) => [
    tenantPolicy('whatsapp_messages_workspace', t.workspaceId),
    primaryKey({ columns: [t.workspaceId, t.business, t.messageId] }),
  ],
).enableRLS();

/**
 * One LinkedIn conversation as one recorder member imports it
 * (companion-linkedin-sync.md §5). `id` is also the `event_bodies.thread_id`
 * its delta events share. The row exists from the first matched capture;
 * `head` is null until a capture is accepted, then changes once per accepted
 * extension.
 * `retracted_at` is the deletion tombstone: no import or receipt replay is
 * honored after it.
 */
export const linkedinThreads = pgTable(
  'linkedin_threads',
  {
    id: id(),
    workspaceId: workspaceId(),
    userId: uuid('user_id').notNull(),
    providerThreadId: text('provider_thread_id').notNull(),
    contactId: uuid('contact_id').notNull(),
    head: uuid('head'),
    retractedAt: timestamptz('retracted_at'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    unique('linkedin_threads_identity_uq').on(t.workspaceId, t.userId, t.providerThreadId),
    unique('linkedin_threads_ws_id_uq').on(t.workspaceId, t.id),
    tenantPolicy('linkedin_threads_workspace', t.workspaceId),
  ],
).enableRLS();

/**
 * The rows one delta event added to a LinkedIn thread, in display order, at
 * an immutable thread position: below the minimum for a prepend, above the
 * maximum for an append. Transcript order follows `position`, not time.
 */
export const linkedinDeltas = pgTable(
  'linkedin_deltas',
  {
    workspaceId: workspaceId(),
    eventId: uuid('event_id').notNull(),
    threadId: uuid('thread_id').notNull(),
    position: integer('position').notNull(),
    rows: jsonb('rows').$type<unknown[]>().notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.workspaceId, t.eventId] }),
    unique('linkedin_deltas_position_uq').on(t.workspaceId, t.threadId, t.position),
    tenantFk(
      'linkedin_deltas_thread_fk',
      [t.workspaceId, t.threadId],
      [linkedinThreads.workspaceId, linkedinThreads.id],
    ),
    tenantPolicy('linkedin_deltas_workspace', t.workspaceId),
  ],
).enableRLS();

/** The saved result of one capture, so a retry with the same capture ID replays it. */
export const linkedinReceipts = pgTable(
  'linkedin_receipts',
  {
    workspaceId: workspaceId(),
    threadId: uuid('thread_id').notNull(),
    captureId: uuid('capture_id').notNull(),
    requestHash: text('request_hash').notNull(),
    response: jsonb('response').notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ columns: [t.workspaceId, t.threadId, t.captureId] }),
    tenantFk(
      'linkedin_receipts_thread_fk',
      [t.workspaceId, t.threadId],
      [linkedinThreads.workspaceId, linkedinThreads.id],
    ),
    tenantPolicy('linkedin_receipts_workspace', t.workspaceId),
  ],
).enableRLS();

export const whatsappWindows = pgTable(
  'whatsapp_windows',
  {
    workspaceId: workspaceId(),
    generation: uuid('generation').notNull(),
    thread: uuid('thread').notNull(),
    inbound: timestamptz('inbound'),
    cutoff: timestamptz('cutoff'),
  },
  (t) => [
    index('whatsapp_windows_workspace_idx').on(t.workspaceId),
    tenantPolicy('whatsapp_windows_workspace', t.workspaceId),
    primaryKey({ columns: [t.generation, t.thread] }),
  ],
).enableRLS();

export const whatsappConsent = pgTable(
  'whatsapp_consent',
  {
    id: id(),
    workspaceId: workspaceId(),
    thread: uuid('thread').notNull(),
    business: text('business').notNull(),
    recipient: text('recipient').notNull(),
    actor: jsonb('actor').$type<Actor>().notNull(),
    affirmative: boolean('affirmative').notNull(),
    givenAt: timestamptz('given_at').notNull(),
    evidence: text('evidence').notNull(),
    recordedAt: timestamptz('recorded_at').notNull().defaultNow(),
  },
  (t) => [
    tenantPolicy('whatsapp_consent_workspace', t.workspaceId),
    index('whatsapp_consent_pair').on(t.workspaceId, t.business, t.recipient, t.recordedAt),
  ],
).enableRLS();

export const whatsappAttempts = pgTable(
  'whatsapp_attempts',
  {
    workspaceId: workspaceId(),
    requestId: uuid('request_id').notNull(),
    generation: uuid('generation').notNull(),
    thread: uuid('thread').notNull(),
    conversation: uuid('conversation').notNull(),
    actor: jsonb('actor').$type<Actor>().notNull(),
    body: text('body').notNull(),
    state: text('state').notNull(),
    dispatched: timestamptz('dispatched'),
    messageId: text('message_id'),
    acknowledgedAt: timestamptz('acknowledged_at'),
    acknowledgedBy: jsonb('acknowledged_by').$type<Actor>(),
    nextCheck: timestamptz('next_check'),
    errorCode: integer('error_code'),
  },
  (t) => [
    index('whatsapp_attempts_due_idx')
      .on(t.generation, t.nextCheck)
      .where(sql`${t.nextCheck} is not null`),
    index('whatsapp_attempts_thread_idx').on(t.workspaceId, t.thread),
    tenantPolicy('whatsapp_attempts_workspace', t.workspaceId),

    primaryKey({ columns: [t.workspaceId, t.requestId] }),
    unique('whatsapp_attempt_message').on(t.generation, t.messageId),
  ],
).enableRLS();

export const whatsappFailures = pgTable(
  'whatsapp_failures',
  {
    workspaceId: workspaceId(),
    generation: uuid('generation').notNull(),
    messageId: text('message_id').notNull(),
    errorCode: integer('error_code'),
  },
  (t) => [
    index('whatsapp_failures_workspace_idx').on(t.workspaceId),
    tenantPolicy('whatsapp_failures_workspace', t.workspaceId),
    primaryKey({ columns: [t.generation, t.messageId] }),
  ],
).enableRLS();

// ---------------------------------------------------------------------------
// Recordings (docs/specs/recording.md §4): audio uploaded in parts, joined,
// transcribed and logged as one event. The audio is not a `files` row: it
// belongs to the recording and has its own quota.
// ---------------------------------------------------------------------------

export type {
  RecordingError,
  RecordingSource,
  RecordingSpeaker,
  RecordingStatus,
  RecordingTurn,
} from '@retainer/shared';

type RecordingTranscript = import('@retainer/shared').RecordingTranscriptState;
type RecordingError = import('@retainer/shared').RecordingError;
type RecordingSource = import('@retainer/shared').RecordingSource;
type RecordingSpeaker = import('@retainer/shared').RecordingSpeaker;
type RecordingStatus = import('@retainer/shared').RecordingStatus;
type RecordingTurn = import('@retainer/shared').RecordingTurn;
type RecordingParticipant = import('@retainer/shared').RecordingParticipant;

/** One row per recording; the row is also its own queue entry (§4.2). */
export const recordings = pgTable(
  'recordings',
  {
    id: id(),
    workspaceId: workspaceId(),
    /** Current owner: a user ID, `key:<actor id>` in key mode, or `agent:<id>` for a customer call. */
    owner: text('owner').notNull(),
    /** Original member, if any. An admin taking ownership on retry does not change it. */
    recordedBy: uuid('recorded_by'),
    /** The actor the credential that started the recording gave (§7). */
    actor: jsonb('actor').$type<Actor>().notNull(),
    clientRecordingId: text('client_recording_id').notNull(),
    source: text('source').$type<RecordingSource>().notNull(),
    intake: text('intake').notNull().default('parts'),
    /** Recall's IDs for the upload, when the intake is `recall` (§14). */
    providerRef: jsonb('provider_ref'),
    /** A signed signal that arrived while a provider check was in flight. */
    recallWake: bigint('recall_wake', { mode: 'number' }).notNull().default(0),
    appVersion: text('app_version'),
    appPlatform: text('app_platform'),
    notes: text('notes').notNull().default(''),
    providerSpeakerTimeline: jsonb('provider_speaker_timeline'),
    status: text('status').$type<RecordingStatus>().notNull().default('open'),
    error: text('error').$type<RecordingError>(),
    /** When the next job is due; the worker leaves a recording alone before it. */
    dueAt: timestamptz('due_at').notNull().defaultNow(),
    leaseUntil: timestamptz('lease_until'),
    fence: bigint('fence', { mode: 'number' }).notNull().default(0),
    transcript: text('transcript').$type<RecordingTranscript>().notNull().default('pending'),
    notesStatus: text('notes_status').notNull().default('off'),
    notesError: text('notes_error'),
    notesAttempts: integer('notes_attempts').notNull().default(0),
    /** Validated model answer and the keys supplied to the model, until the answer is written. */
    notesAnswer: jsonb('notes_answer'),
    notesRun: jsonb('notes_run'),
    notesStartedFence: bigint('notes_started_fence', { mode: 'number' }),
    /** Claims made by logging are identifiable even if someone re-enters the same title. */
    fallbackTitleAssertionId: uuid('fallback_title_assertion_id'),
    notesFieldId: uuid('notes_field_id'),
    startedAt: timestamptz('started_at').notNull(),
    durationMs: integer('duration_ms'),
    title: text('title'),
    titleFallback: boolean('title_fallback').notNull().default(false),
    participants: jsonb('participants').$type<RecordingParticipant[]>().notNull().default([]),
    attendeeNames: jsonb('attendee_names').$type<string[]>().notNull().default([]),
    about: jsonb('about').$type<string[]>().notNull().default([]),
    meeting: jsonb('meeting').$type<{ url?: string; platform?: string }>(),
    calendarEntry: uuid('calendar_entry'),
    mediaType: text('media_type').notNull(),
    storageId: text('storage_id').notNull(),
    audioKey: text('audio_key'),
    audioBytes: bigint('audio_bytes', { mode: 'number' }),
    audioSha256: text('audio_sha256'),
    /** When the audio was erased, keeping the event and transcript (§11). */
    audioErasedAt: timestamptz('audio_erased_at'),
    partial: boolean('partial').notNull().default(false),
    /** How many parts the seal listed (0..n-1); null for a seal by the server (§5.3). */
    partCount: integer('part_count'),
    /** The hash of the sealed list of parts and duration; a different seal is a conflict. */
    sealHash: text('seal_hash'),
    sealedAt: timestamptz('sealed_at'),
    /** The last time a part's address was issued, for the 24-hour seal (§5.3). */
    activityAt: timestamptz('activity_at').notNull().defaultNow(),
    speakers: jsonb('speakers').$type<Record<string, RecordingSpeaker>>().notNull().default({}),
    providerSpeakerNames: jsonb('provider_speaker_names').$type<Record<string, string>>(),
    turns: jsonb('turns').$type<RecordingTurn[]>(),
    language: text('language'),
    attemptId: uuid('attempt_id'),
    eventId: uuid('event_id'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    unique('recordings_ws_id_uq').on(t.workspaceId, t.id),
    unique('recordings_client_uq').on(t.workspaceId, t.owner, t.clientRecordingId),
    unique('recordings_audio_key_uq').on(t.audioKey),
    uniqueIndex('recordings_recall_upload_idx')
      .on(sql`(${t.providerRef}->>'uploadId')`)
      .where(sql`${t.intake}='recall'`),
    // The list's outstanding filter (§12), per member, newest first.
    index('recordings_outstanding_idx')
      .on(t.workspaceId, t.owner, t.id)
      .where(
        sql`${t.status} in ('sealed','joined','failed') or (${t.status}='done' and ${t.transcript}='pending')`,
      ),
    index('recordings_due_idx')
      .on(t.dueAt)
      .where(
        sql`${t.status} in ('open','sealed','joined') or (${t.status}='done' and (${t.transcript}='pending' or ${t.notesStatus}='pending'))`,
      ),
    index('recordings_owner_idx').on(t.workspaceId, t.owner, t.createdAt),
    index('recordings_event_idx').on(t.workspaceId, t.eventId),
    index('recordings_calendar_idx').on(t.workspaceId, t.calendarEntry),
    check(
      'recordings_source',
      sql`${t.source} in ('web','upload','desktop','extension','ios','call')`,
    ),
    check('recordings_intake', sql`${t.intake} in ('parts','recall')`),
    check(
      'recordings_status',
      sql`${t.status} in ('open','sealed','joined','failed','done','discarded')`,
    ),
    check(
      'recordings_error',
      sql`(${t.status}='failed') = (${t.error} is not null) and (${t.error} is null or ${t.error} in ('missing_parts','join_failed','provider_failed','transcription_failed','cannot_log','owner_left'))`,
    ),
    check('recordings_transcript', sql`${t.transcript} in ('pending','ready','failed','off')`),
    check('recordings_done', sql`(${t.status}='done') = (${t.eventId} is not null)`),
    check(
      'recordings_notes',
      sql`${t.notesStatus}='off' or (${t.status}='done' and ${t.notesStatus} in ('pending','ready','failed'))`,
    ),
    check(
      'recordings_notes_error',
      sql`(${t.notesStatus}='failed') = (${t.notesError} is not null) and (${t.notesError} is null or ${t.notesError} in ('model','empty','too_long','refused','write'))`,
    ),
    check('recordings_notes_attempts', sql`${t.notesAttempts}>=0`),
    tenantPolicy('recordings_workspace', t.workspaceId),
  ],
).enableRLS();

/** Opaque provider erasures survive a workspace purge, like stored-object erasures. */
export const recallDeletions = pgTable(
  'recall_deletions',
  {
    uploadId: uuid('upload_id').primaryKey(),
    region: text('region').notNull(),
    dueAt: timestamptz('due_at').notNull().defaultNow(),
    createdAt: createdAt(),
  },
  (t) => [index('recall_deletions_due_idx').on(t.region, t.dueAt)],
).enableRLS();

/** One row for every part address issued (§5.1). Erased parts are deleted. */
export const recordingParts = pgTable(
  'recording_parts',
  {
    workspaceId: workspaceId(),
    recordingId: uuid('recording_id').notNull(),
    index: integer('index').notNull(),
    bytes: integer('bytes').notNull(),
    sha256: text('sha256').notNull(),
    storageId: text('storage_id').notNull(),
    objectKey: text('object_key').notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ columns: [t.workspaceId, t.recordingId, t.index] }),
    unique('recording_parts_object_key_uq').on(t.objectKey),
    tenantFk(
      'recording_parts_recording_fk',
      [t.workspaceId, t.recordingId],
      [recordings.workspaceId, recordings.id],
    ),
    check('recording_parts_bytes', sql`${t.bytes}>0 and ${t.bytes}<=8388608`),
    check('recording_parts_index', sql`${t.index}>=0 and ${t.index}<2000`),
    tenantPolicy('recording_parts_workspace', t.workspaceId),
  ],
).enableRLS();

/**
 * One row for every request sent to the speech provider (§6.2), written
 * before the request is sent. It is also the usage record.
 */
export const transcriptionAttempts = pgTable(
  'transcription_attempts',
  {
    id: id(),
    workspaceId: workspaceId(),
    recordingId: uuid('recording_id').notNull(),
    provider: text('provider').notNull(),
    /** `sending` until the provider answered; `unknown` when that answer was lost. */
    state: text('state').notNull().default('sending'),
    /** The provider's transcript ID, which fetches and deletes the result. */
    providerId: text('provider_id'),
    requestId: text('request_id'),
    audioSeconds: integer('audio_seconds').notNull(),
    /** Starts the provider refused with a clear answer; three are tried. */
    refusals: integer('refusals').notNull().default(0),
    /** When the provider's copy must be deleted (again); null once deleted or never stored. */
    deleteDueAt: timestamptz('delete_due_at'),
    createdAt: createdAt(),
    sentAt: timestamptz('sent_at'),
    finishedAt: timestamptz('finished_at'),
  },
  (t) => [
    unique('transcription_attempts_ws_id_uq').on(t.workspaceId, t.id),
    tenantFk(
      'transcription_attempts_recording_fk',
      [t.workspaceId, t.recordingId],
      [recordings.workspaceId, recordings.id],
    ),
    index('transcription_attempts_recording_idx').on(t.workspaceId, t.recordingId),
    index('transcription_attempts_delete_idx')
      .on(t.deleteDueAt)
      .where(sql`${t.deleteDueAt} is not null`),
    index('transcription_attempts_usage_idx').on(t.workspaceId, t.createdAt),
    check(
      'transcription_attempts_state',
      sql`${t.state} in ('sending','sent','unknown','refused','done','failed','abandoned')`,
    ),
    tenantPolicy('transcription_attempts_workspace', t.workspaceId),
  ],
).enableRLS();

/**
 * A provider's copy of a transcript still owed a delete when its workspace
 * was removed for good (recording spec §11). The workspace's cascade
 * removes its attempts, so the removal copies each one here first; no
 * foreign key reaches it. Read and written only through definer functions.
 */
export const transcriptDeletions = pgTable(
  'transcript_deletions',
  {
    attemptId: uuid('attempt_id').primaryKey(),
    /** The removed workspace and recording: the speech token's claims. */
    workspaceId: uuid('workspace_id').notNull(),
    recordingId: uuid('recording_id').notNull(),
    providerId: text('provider_id').notNull(),
    /** Deleted once more after this, in case the provider finished a job late. */
    finalAfter: timestamptz('final_after').notNull(),
    dueAt: timestamptz('due_at').notNull().defaultNow(),
    leaseUntil: timestamptz('lease_until'),
    tries: integer('tries').notNull().default(0),
  },
  (t) => [index('transcript_deletions_due_idx').on(t.dueAt)],
).enableRLS();

/** Recording's workspace settings (§6.3, §7, §11). No row means off. */
export const recordingSettings = pgTable(
  'recording_settings',
  {
    workspaceId: uuid('workspace_id')
      .primaryKey()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    enabled: boolean('enabled').notNull().default(false),
    /** Legacy recording selection, retained for rolling upgrades. */
    eventTypeId: uuid('event_type_id'),
    /** Days after the recording the audio is erased; null keeps it forever. */
    keepAudioDays: integer('keep_audio_days'),
    notesEnabled: boolean('notes_enabled').notNull().default(false),
    createGuests: boolean('create_guests').notNull().default(false),
    /** Event type ID to notes override field ID for non-default customer calls. */
    notesFields: jsonb('notes_fields').$type<Record<string, string>>().notNull().default({}),
    personTypeId: uuid('person_type_id'),
    personFields: jsonb('person_fields')
      .$type<Partial<Record<'email' | 'name' | 'company', string>>>()
      .notNull()
      .default({}),
    notesInstructions: text('notes_instructions'),
    updatedBy: jsonb('updated_by').$type<Actor>(),
    updatedAt: updatedAt(),
  },
  (t) => [
    check(
      'recording_settings_keep',
      sql`${t.keepAudioDays} is null or ${t.keepAudioDays} in (30,90)`,
    ),
    check('recording_settings_notes_instructions', sql`char_length(${t.notesInstructions})<=2000`),
    tenantPolicy('recording_settings_workspace', t.workspaceId),
  ],
).enableRLS();

/** Calls reserved before invoking the notes model, including interrupted calls. */
export const recordingNotesDays = pgTable(
  'recording_notes_days',
  {
    workspaceId: workspaceId(),
    day: date('day').notNull(),
    count: integer('count').notNull().default(0),
  },
  (t) => [
    primaryKey({ columns: [t.workspaceId, t.day] }),
    check('recording_notes_days_count', sql`${t.count} >= 0`),
    tenantPolicy('recording_notes_days_workspace', t.workspaceId),
  ],
).enableRLS();

export const voiceAgents = pgTable(
  'voice_agents',
  {
    id: id(),
    workspaceId: workspaceId(),
    chatId: uuid('chat_id'),
    name: text('name').notNull(),
    activeVersionId: uuid('active_version_id'),
    pauseReason: text('pause_reason'),
    /** Channels a person turned off: no conversation starts and nothing is sent there. */
    channelsOff: text('channels_off').array().notNull().default(sql`'{}'::text[]`),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    check(
      'voice_agents_channels_off',
      sql`${t.channelsOff} <@ array['email','whatsapp','phone']::text[]`,
    ),
    unique('voice_agents_ws_id_uq').on(t.workspaceId, t.id),
    index('voice_agents_version_idx').on(t.workspaceId, t.id, t.activeVersionId),
    foreignKey({
      name: 'voice_agents_active_version_fk',
      columns: [t.workspaceId, t.id, t.activeVersionId],
      foreignColumns: [
        voiceAgentVersions.workspaceId,
        voiceAgentVersions.agentId,
        voiceAgentVersions.id,
      ],
    }),
    tenantPolicy('voice_agents_workspace', t.workspaceId),
  ],
).enableRLS();

export const voiceAgentVersions = pgTable(
  'voice_agent_versions',
  {
    id: id(),
    workspaceId: workspaceId(),
    agentId: uuid('agent_id').notNull(),
    definition: jsonb('definition').notNull(),
    note: text('note'),
    contracts: jsonb('contracts').notNull().default({}),
    publishedBy: jsonb('published_by').$type<Actor>().notNull(),
    createdAt: createdAt(),
  },
  (t): PgTableExtraConfigValue[] => [
    unique('voice_agent_versions_ws_agent_id_uq').on(t.workspaceId, t.agentId, t.id),
    tenantFk(
      'voice_agent_versions_agent_fk',
      [t.workspaceId, t.agentId],
      [voiceAgents.workspaceId, voiceAgents.id],
    ),
    tenantPolicy('voice_agent_versions_workspace', t.workspaceId),
  ],
).enableRLS();

export const voiceAgentProposals = pgTable(
  'voice_agent_proposals',
  {
    id: id(),
    workspaceId: workspaceId(),
    agentId: uuid('agent_id').notNull(),
    baseVersionId: uuid('base_version_id'),
    definition: jsonb('definition').notNull(),
    proposedBy: jsonb('proposed_by').$type<Actor>().notNull(),
    proposedByStaff: boolean('proposed_by_staff').notNull().default(false),
    publishedVersionId: uuid('published_version_id'),
    withdrawnAt: timestamptz('withdrawn_at'),
    expectedImpact: text('expected_impact'),
    accessRequestedBy: jsonb('access_requested_by').$type<Actor>(),
    accountDecisions: jsonb('account_decisions').notNull().default({}),
    createdAt: createdAt(),
  },
  (t) => [
    tenantFk(
      'voice_agent_proposals_agent_fk',
      [t.workspaceId, t.agentId],
      [voiceAgents.workspaceId, voiceAgents.id],
    ),
    index('voice_agent_proposals_agent_idx').on(t.workspaceId, t.agentId, t.createdAt),
    tenantPolicy('voice_agent_proposals_workspace', t.workspaceId),
  ],
).enableRLS();

export const customerNumbers = pgTable(
  'customer_numbers',
  {
    id: id(),
    workspaceId: workspaceId(),
    number: text('number').notNull(),
    provider: text('provider').notNull(),
    providerId: text('provider_id').notNull(),
    whatsapp: boolean('whatsapp').notNull().default(false),
    /** Who last turned WhatsApp on or off for the number (the operator). */
    whatsappChangedBy: jsonb('whatsapp_changed_by').$type<Actor>(),
    assignedBy: jsonb('assigned_by').$type<Actor>().notNull(),
    unassignedBy: jsonb('unassigned_by').$type<Actor>(),
    unassignedAt: timestamptz('unassigned_at'),
    createdAt: createdAt(),
  },
  (t) => [
    unique('customer_numbers_ws_id_uq').on(t.workspaceId, t.id),
    uniqueIndex('customer_numbers_assigned_uq').on(t.number).where(sql`${t.unassignedAt} is null`),
    uniqueIndex('customer_numbers_provider_assigned_uq')
      .on(t.provider, t.providerId)
      .where(sql`${t.unassignedAt} is null`),
    check('customer_numbers_e164', sql`${t.number} ~ '^[+][1-9][0-9]{7,14}$'`),
    tenantPolicy('customer_numbers_workspace', t.workspaceId),
  ],
).enableRLS();

export const whatsappTemplates = pgTable(
  'whatsapp_templates',
  {
    id: id(),
    workspaceId: workspaceId(),
    sid: text('sid').notNull(),
    content: jsonb('content').notNull(),
    createdBy: jsonb('created_by').$type<Actor>().notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    unique().on(t.workspaceId, t.sid),
    tenantPolicy('whatsapp_templates_workspace', t.workspaceId),
  ],
).enableRLS();

export const voiceAgentLines = pgTable(
  'voice_agent_lines',
  {
    id: id(),
    workspaceId: workspaceId(),
    agentId: uuid('agent_id').notNull(),
    numberId: uuid('number_id'),
    slug: text('slug'),
    createdBy: jsonb('created_by').$type<Actor>(),
    detachedBy: jsonb('detached_by').$type<Actor>(),
    detachedAt: timestamptz('detached_at'),
    /** Members whose accounts the agent may use on this line, beyond those its version names. */
    accountOwners: text('account_owners').array().notNull().default(sql`'{}'::text[]`),
    createdAt: createdAt(),
  },
  (t) => [
    unique('voice_agent_lines_ws_id_uq').on(t.workspaceId, t.id),
    unique('voice_agent_lines_slug_uq').on(t.slug),
    uniqueIndex('voice_agent_lines_number_uq').on(t.numberId).where(sql`${t.detachedAt} is null`),
    index('voice_agent_lines_agent_idx').on(t.workspaceId, t.agentId),
    index('voice_agent_lines_number_idx').on(t.workspaceId, t.numberId),
    check('voice_agent_lines_address', sql`num_nonnulls(${t.numberId}, ${t.slug}) = 1`),
    tenantFk(
      'voice_agent_lines_agent_fk',
      [t.workspaceId, t.agentId],
      [voiceAgents.workspaceId, voiceAgents.id],
    ),
    tenantFk(
      'voice_agent_lines_number_fk',
      [t.workspaceId, t.numberId],
      [customerNumbers.workspaceId, customerNumbers.id],
    ),
    tenantPolicy('voice_agent_lines_workspace', t.workspaceId),
  ],
).enableRLS();

export const customerConversations = pgTable(
  'customer_conversations',
  {
    id: id(),
    workspaceId: workspaceId(),
    agentId: uuid('agent_id'),
    versionId: uuid('version_id'),
    lineId: uuid('line_id'),
    lineClosedToIngress: boolean('line_closed_to_ingress').notNull().default(false),
    providerCallSid: text('provider_call_sid'),
    previewBy: jsonb('preview_by').$type<Actor>(),
    previewDefinition: jsonb('preview_definition'),
    testerPersonId: text('tester_person_id'),
    testerStaff: jsonb('tester_staff').$type<{
      userId: string;
      sessionId: string;
      grantId: string;
    }>(),
    channel: text('channel').notNull(),
    direction: text('direction').notNull().default('inbound'),
    /** A call an agent placed (outbound spec §9): whom, from which number, why, and for which job. */
    calledRecordId: uuid('called_record_id'),
    fromNumberId: uuid('from_number_id'),
    goal: text('goal'),
    jobId: uuid('job_id'),
    jobActionId: uuid('job_action_id'),
    /**
     * A call of an agent (agents-rebuild-step-3 §6): the agent and version it was admitted on,
     * and its lease in `job_runs`. `from_number_id` is then the workspace's number both ways.
     */
    planId: uuid('plan_id'),
    planVersionId: uuid('plan_version_id'),
    runId: uuid('run_id'),
    /** Why Retainer hung up: a mailbox answered, or a person stopped the job. */
    hangupReason: text('hangup_reason'),
    /** The call reached its job, so the change feed leaves its event alone. */
    settledForJobs: boolean('settled_for_jobs').notNull().default(false),
    callerNumber: text('caller_number'),
    status: text('status').notNull(),
    admissionHash: text('admission_hash'),
    tokenHash: text('token_hash'),
    admissionExpiresAt: timestamptz('admission_expires_at').notNull(),
    deadline: timestamptz('deadline').notNull(),
    model: jsonb('model').notNull(),
    scope: jsonb('scope'),
    /** What the agent was told about the customer at its latest claim (voice agents spec §7). */
    brief: jsonb('brief'),
    textHistory: jsonb('text_history').notNull().default([]),
    turns: integer('turns').notNull().default(0),
    slots: jsonb('slots').notNull().default({}),
    startedAt: timestamptz('started_at'),
    endedAt: timestamptz('ended_at'),
    finish: jsonb('finish'),
    outcome: text('outcome'),
    eventId: uuid('event_id'),
    /** The resolved customer link at logging. A replacement must not inherit its eligibility. */
    customerParticipantLinkId: uuid('customer_participant_link_id'),
    createdAt: createdAt(),
  },
  (t) => [
    unique('customer_conversations_ws_id_uq').on(t.workspaceId, t.id),
    tenantFk(
      'customer_conversations_agent_fk',
      [t.workspaceId, t.agentId],
      [voiceAgents.workspaceId, voiceAgents.id],
    ),
    foreignKey({
      name: 'customer_conversations_version_fk',
      columns: [t.workspaceId, t.agentId, t.versionId],
      foreignColumns: [
        voiceAgentVersions.workspaceId,
        voiceAgentVersions.agentId,
        voiceAgentVersions.id,
      ],
    }),
    uniqueIndex('customer_conversations_event_uq')
      .on(t.eventId)
      .where(sql`${t.eventId} is not null`),
    foreignKey({
      name: 'customer_conversations_line_fk',
      columns: [t.workspaceId, t.lineId],
      foreignColumns: [voiceAgentLines.workspaceId, voiceAgentLines.id],
    }),
    uniqueIndex('customer_conversations_call_sid_uq')
      .on(t.providerCallSid)
      .where(sql`${t.providerCallSid} is not null`),
    uniqueIndex('customer_conversations_job_action_uq')
      .on(t.jobActionId)
      .where(sql`${t.jobActionId} is not null`),
    index('customer_conversations_number_idx')
      .on(t.fromNumberId)
      .where(sql`${t.fromNumberId} is not null`),
    index('customer_conversations_job_idx').on(t.jobId).where(sql`${t.jobId} is not null`),
    index('customer_conversations_outbound_idx')
      .on(t.workspaceId, t.callerNumber, t.createdAt)
      .where(sql`${t.direction} = 'outbound'`),
    tenantFk(
      'customer_conversations_number_fk',
      [t.workspaceId, t.fromNumberId],
      [customerNumbers.workspaceId, customerNumbers.id],
    ),
    check(
      'customer_conversations_outbound',
      sql`(${t.direction} = 'outbound') = (${t.jobActionId} is not null) and (${t.direction} = 'inbound' or (num_nonnulls(${t.fromNumberId}, ${t.jobId}, ${t.callerNumber}) = 3 and (${t.planId} is not null or num_nonnulls(${t.calledRecordId}, ${t.goal}) = 2)))`,
    ),
    check('customer_conversations_hangup', sql`${t.hangupReason} in ('machine','stopped')`),
    index('customer_conversations_phone_budget_idx')
      .on(t.createdAt)
      .where(sql`${t.providerCallSid} is not null or ${t.direction} = 'outbound'`),
    index('customer_conversations_line_idx').on(t.workspaceId, t.lineId),
    // One message conversation accepts new messages per sender on a line (spec §5.4).
    uniqueIndex('customer_conversations_line_sender_uq')
      .on(t.lineId, t.callerNumber)
      .where(
        sql`${t.channel} = 'text' and ${t.lineId} is not null and not ${t.lineClosedToIngress} and ${t.status} in ('waiting','ringing','open')`,
      ),
    // Message maintenance includes conversations that stopped accepting new messages.
    index('customer_conversations_live_lines_idx')
      .on(t.workspaceId, t.createdAt)
      .where(sql`${t.lineId} is not null and ${t.status} in ('waiting','ringing','open')`),
    // A sender's history on a line: hourly limits and missed conversations.
    index('customer_conversations_sender_idx').on(
      t.workspaceId,
      t.lineId,
      t.callerNumber,
      t.createdAt,
    ),
    // The Conversations list, for the workspace and for one agent.
    index('customer_conversations_created_idx').on(t.workspaceId, t.createdAt, t.id),
    index('customer_conversations_agent_created_idx').on(
      t.workspaceId,
      t.agentId,
      t.createdAt,
      t.id,
    ),
    index('customer_conversations_usage_idx').on(t.workspaceId, t.channel, t.createdAt),
    index('customer_conversations_version_idx').on(t.workspaceId, t.agentId, t.versionId),
    check(
      'customer_conversations_status',
      sql`${t.status} in ('waiting','ringing','open','ended','logged','log_failed','missed')`,
    ),
    check('customer_conversations_channel', sql`${t.channel} in ('voice','text')`),
    check(
      'customer_conversations_version',
      sql`(${t.previewBy} is null and ${t.agentId} is not null and ${t.versionId} is not null and ${t.previewDefinition} is null) or (${t.previewBy} is not null and ${t.versionId} is null and ${t.previewDefinition} is not null) or (num_nonnulls(${t.previewBy}, ${t.agentId}, ${t.versionId}, ${t.previewDefinition}, ${t.lineId}) = 0 and ${t.fromNumberId} is not null and ${t.channel} = 'voice')`,
    ),
    // Only an assignment's call holds a lease. One nobody answered may have neither.
    check(
      'customer_conversations_lease',
      sql`${t.runId} is null or num_nonnulls(${t.jobId}, ${t.planId}, ${t.planVersionId}) = 3`,
    ),
    uniqueIndex('customer_conversations_run_uq').on(t.runId).where(sql`${t.runId} is not null`),
    tenantPolicy('customer_conversations_workspace', t.workspaceId),
  ],
).enableRLS();

export const customerActionCalls = pgTable(
  'customer_action_calls',
  {
    workspaceId: workspaceId(),
    conversationId: uuid('conversation_id').notNull(),
    key: text('key').notNull(),
    name: text('name').notNull(),
    input: jsonb('input').notNull(),
    effect: text('effect').notNull(),
    result: jsonb('result'),
    jobId: uuid('job_id'),
    touchedRecords: jsonb('touched_records').$type<string[]>().notNull().default([]),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ columns: [t.workspaceId, t.conversationId, t.key] }),
    tenantFk(
      'customer_action_calls_conversation_fk',
      [t.workspaceId, t.conversationId],
      [customerConversations.workspaceId, customerConversations.id],
    ),
    // What agents sent lately (`recentSends`). An index on `touched_records`
    // would go unused: its operator is not leakproof, so row security runs first.
    index('customer_action_calls_sends_idx')
      .on(t.workspaceId, t.createdAt)
      .where(sql`${t.effect}='send'`),
    tenantPolicy('customer_action_calls_workspace', t.workspaceId),
  ],
).enableRLS();

/** The WhatsApp inbox (spec §5.4). Browser previews keep their turns on the conversation. */
export const customerMessages = pgTable(
  'customer_messages',
  {
    id: id(),
    workspaceId: workspaceId(),
    conversationId: uuid('conversation_id').notNull(),
    provider: text('provider').notNull(),
    providerMessageId: text('provider_message_id').notNull(),
    status: text('status').notNull().default('queued'),
    text: text('text'),
    reply: text('reply'),
    attachment: boolean('attachment').notNull().default(false),
    /** The attached file at the provider, and its MIME type. The file itself is not kept. */
    mediaId: text('media_id'),
    mediaType: text('media_type'),
    /** Why the agent chose not to answer. */
    noAnswer: text('no_answer'),
    receivedAt: timestamptz('received_at').notNull().defaultNow(),
    dueAt: timestamptz('due_at').notNull().defaultNow(),
    leaseUntil: timestamptz('lease_until'),
    generation: integer('generation').notNull().default(0),
    /** When the message was last handed to the runtime, and when the runtime claimed it. */
    dispatchedAt: timestamptz('dispatched_at'),
    claimedAt: timestamptz('claimed_at'),
    responseAttempts: integer('response_attempts').notNull().default(0),
    deliveryAttempts: integer('delivery_attempts').notNull().default(0),
  },
  (t) => [
    unique('customer_messages_provider_uq').on(t.provider, t.providerMessageId),
    // Daily reply limits count messages handed out today.
    index('customer_messages_dispatched_idx')
      .on(t.workspaceId, t.dispatchedAt)
      .where(sql`${t.dispatchedAt} is not null`),
    index('customer_messages_due_idx')
      .on(t.dueAt)
      .where(sql`${t.status} in ('queued','processing','reply_ready','sending')`),
    index('customer_messages_conversation_idx').on(
      t.workspaceId,
      t.conversationId,
      t.receivedAt,
      t.id,
    ),
    tenantFk(
      'customer_messages_conversation_fk',
      [t.workspaceId, t.conversationId],
      [customerConversations.workspaceId, customerConversations.id],
    ),
    check(
      'customer_messages_status',
      sql`${t.status} in ('queued','processing','reply_ready','sending','sent','no_answer','failed','uncertain','expired')`,
    ),
    tenantPolicy('customer_messages_workspace', t.workspaceId),
  ],
).enableRLS();

/**
 * One workspace number and one contact, for the WhatsApp page
 * (docs/specs/whatsapp-page-v0.md §3). Only `whatsapp-channel` writes here.
 */
export const whatsappNumberChats = pgTable(
  'whatsapp_number_chats',
  {
    id: id(),
    workspaceId: workspaceId(),
    /** The number itself: its chats stay readable once it is unassigned. */
    number: text('number').notNull(),
    /** A phone number, or WhatsApp's ID for someone who hides theirs. */
    contact: text('contact').notNull(),
    /** The name on the person's WhatsApp profile. */
    contactName: text('contact_name'),
    lastMessageAt: timestamptz('last_message_at').notNull(),
    lastInboundAt: timestamptz('last_inbound_at'),
    /** Messages past the hourly limit, counted and not kept. Approximate. */
    unsavedMessages: integer('unsaved_messages').notNull().default(0),
    /** When messages of agents are next due on the timeline. Null when all are logged. */
    logAt: timestamptz('log_at'),
    createdAt: createdAt(),
  },
  (t) => [
    unique('whatsapp_number_chats_ws_id_uq').on(t.workspaceId, t.id),
    unique('whatsapp_number_chats_contact_uq').on(t.workspaceId, t.number, t.contact),
    index('whatsapp_number_chats_recent_idx').on(t.workspaceId, t.lastMessageAt, t.id),
    index('whatsapp_number_chats_log_idx').on(t.logAt).where(sql`${t.logAt} is not null`),
    tenantPolicy('whatsapp_number_chats_workspace', t.workspaceId),
  ],
).enableRLS();

/** The numbered questions offered in reply to a teammate's message, in the order listed. */
export type WhatsAppReplyChoices = {
  state: 'open' | 'used' | 'refused';
  original: string;
  member: string;
  plan: string;
  questions: string[];
};

/** Copies of what was said. Automations keep their own queue in `customer_messages`. */
export const whatsappNumberMessages = pgTable(
  'whatsapp_number_messages',
  {
    id: id(),
    workspaceId: workspaceId(),
    chatId: uuid('chat_id').notNull(),
    replyChoices: jsonb('reply_choices').$type<WhatsAppReplyChoices>(),
    /** The provider's ID of a received message, or the sender's own ID of a sent one. */
    key: text('key').notNull(),
    direction: text('direction').notNull(),
    /** Who sent it. Null for the contact. */
    author: jsonb('author').$type<Actor>(),
    kind: text('kind').notNull(),
    text: text('text'),
    /** The labels of a template's buttons. */
    buttons: text('buttons').array().notNull().default(sql`'{}'::text[]`),
    /** The attached file at the provider, and its MIME type. The file itself is not kept. */
    mediaId: text('media_id'),
    mediaType: text('media_type'),
    status: text('status'),
    providerMessageId: text('provider_message_id'),
    sentAt: timestamptz('sent_at').notNull(),
    /** An agent's channel saved it and the timeline does not have it yet. */
    awaitsLog: boolean('awaits_log').notNull().default(false),
    createdAt: createdAt(),
  },
  (t) => [
    unique('whatsapp_number_messages_key_uq').on(t.workspaceId, t.key),
    index('whatsapp_number_messages_chat_idx').on(t.workspaceId, t.chatId, t.sentAt, t.id),
    index('whatsapp_number_messages_awaits_log_idx')
      .on(t.workspaceId, t.chatId, t.sentAt, t.id)
      .where(sql`${t.awaitsLog}`),
    // Which workspace has a message that the provider delivers again.
    index('whatsapp_number_messages_received_idx')
      .on(t.providerMessageId)
      .where(sql`${t.direction} = 'in'`),
    tenantFk(
      'whatsapp_number_messages_chat_fk',
      [t.workspaceId, t.chatId],
      [whatsappNumberChats.workspaceId, whatsappNumberChats.id],
    ),
    check('whatsapp_number_messages_kind', sql`${t.kind} in ('text','template','attachment')`),
    check(
      'whatsapp_number_messages_direction',
      sql`(${t.direction} = 'in' and ${t.author} is null and ${t.status} is null) or
    (${t.direction} = 'out' and ${t.author} is not null and ${t.status} is not null
      and ${t.status} in ('sent','failed','uncertain'))`,
    ),
    tenantPolicy('whatsapp_number_messages_workspace', t.workspaceId),
  ],
).enableRLS();

/** Whether a workspace's members can read its chats. Only `whatsapp-chats` uses it. */
export const whatsappPage = pgTable(
  'whatsapp_page',
  {
    workspaceId: workspaceId().primaryKey(),
    isOn: boolean('is_on').notNull(),
    changedBy: jsonb('changed_by').$type<Actor>().notNull(),
    changedAt: timestamptz('changed_at').notNull().defaultNow(),
  },
  (t) => [tenantPolicy('whatsapp_page_workspace', t.workspaceId)],
).enableRLS();

// Ingress and maintenance resolve identities and due work before a workspace
// is known. Ordinary workspace transactions retain the workspace policy.
function agentWhatsAppRegistryPolicy(name: string) {
  const active = sql`current_setting('app.agent_whatsapp_registry', true) = 'on'`;
  return pgPolicy(name, { for: 'all', to: 'retainer_app', using: active, withCheck: active });
}

export const agentWhatsAppLinks = pgTable(
  'agent_whatsapp_links',
  {
    id: id(),
    workspaceId: workspaceId(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    phone: text('phone').notNull().unique(),
    senderId: text('sender_id').unique(),
    sessionId: uuid('session_id'),
    generation: integer('generation').notNull().default(1),
    activatedAt: timestamptz('activated_at').notNull(),
    lastUsedAt: timestamptz('last_used_at').notNull(),
    announceWorkspace: boolean('announce_workspace').notNull().default(false),
    phoneMatch: boolean('phone_match').notNull().default(true),
    dispatchHash: text('dispatch_hash'),
    dispatchUntil: timestamptz('dispatch_until'),
    /** "Can act for me" on the member's own WhatsApp, off by default (agent-trust spec 5). */
    trustedAt: timestamptz('trusted_at'),
  },
  (t) => [
    unique('agent_whatsapp_links_user_uq').on(t.userId),
    index('agent_whatsapp_links_workspace_idx').on(t.workspaceId),
    tenantPolicy('agent_whatsapp_links_workspace', t.workspaceId),
    agentWhatsAppRegistryPolicy('agent_whatsapp_links_registry'),
    pgPolicy('agent_whatsapp_links_control', {
      to: 'retainer_control',
      using: sql`true`,
      withCheck: sql`true`,
    }),
  ],
).enableRLS();

export const agentWhatsAppBlocks = pgTable(
  'agent_whatsapp_blocks',
  {
    workspaceId: workspaceId(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
  },
  (t) => [
    primaryKey({ columns: [t.workspaceId, t.userId] }),
    index('agent_whatsapp_blocks_user_idx').on(t.userId),
    tenantPolicy('agent_whatsapp_blocks_workspace', t.workspaceId),
  ],
).enableRLS();

export const agentWhatsAppNotices = pgTable(
  'agent_whatsapp_notices',
  {
    workspaceId: workspaceId(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ columns: [t.workspaceId, t.userId] }),
    index('agent_whatsapp_notices_user_idx').on(t.userId),
    tenantPolicy('agent_whatsapp_notices_workspace', t.workspaceId),
  ],
).enableRLS();

export const agentWhatsAppChallenges = pgTable(
  'agent_whatsapp_challenges',
  {
    userId: uuid('user_id')
      .primaryKey()
      .references(() => users.id, { onDelete: 'cascade' }),
    workspaceId: workspaceId(),
    phone: text('phone').notNull(),
    sessionDigest: text('session_digest').notNull(),
    codeDigest: text('code_digest').notNull(),
    attempts: integer('attempts').notNull().default(0),
    expiresAt: timestamptz('expires_at').notNull(),
  },
  (t) => [
    index('agent_whatsapp_challenges_workspace_idx').on(t.workspaceId),
    tenantPolicy('agent_whatsapp_challenges_workspace', t.workspaceId),
    agentWhatsAppRegistryPolicy('agent_whatsapp_challenges_registry'),
  ],
).enableRLS();

export const agentWhatsAppRates = pgTable('agent_whatsapp_rates', {
  key: text('key').primaryKey(),
  count: integer('count').notNull(),
  resetsAt: timestamptz('resets_at').notNull(),
});

export const agentWhatsAppAdapterState = pgTable('agent_whatsapp_adapter_state', {
  key: text('key').primaryKey(),
  value: jsonb('value').notNull(),
  expiresAt: timestamptz('expires_at').notNull(),
});

export const agentWhatsAppInbox = pgTable(
  'agent_whatsapp_inbox',
  {
    id: id(),
    workspaceId: uuid('workspace_id').references(() => workspaces.id, { onDelete: 'cascade' }),
    linkId: uuid('link_id').references(() => agentWhatsAppLinks.id, { onDelete: 'set null' }),
    generation: integer('generation'),
    sessionId: uuid('session_id').references(() => agentSessions.id, { onDelete: 'set null' }),
    turnId: uuid('turn_id').references(() => agentTurns.id, { onDelete: 'set null' }),
    providerMessageId: text('provider_message_id'),
    recipient: text('recipient'),
    body: text('body'),
    notice: text('notice'),
    outcome: text('outcome'),
    state: text('state').notNull(),
    createdAt: createdAt(),
    sentAt: timestamptz('sent_at').notNull(),
    nextAttemptAt: timestamptz('next_attempt_at').notNull().defaultNow(),
    replyStartedAt: timestamptz('reply_started_at'),
    announceWorkspace: boolean('announce_workspace').notNull().default(false),
    part: integer('part').notNull().default(0),
  },
  (t) => [
    index('agent_whatsapp_inbox_link_idx').on(t.linkId, t.generation, t.createdAt, t.id),
    index('agent_whatsapp_inbox_session_idx').on(t.sessionId),
    index('agent_whatsapp_inbox_workspace_idx').on(t.workspaceId),
    index('agent_whatsapp_inbox_turn_idx').on(t.turnId),
    index('agent_whatsapp_inbox_due_idx').on(t.state, t.nextAttemptAt),
    tenantPolicy('agent_whatsapp_inbox_workspace', t.workspaceId),
    agentWhatsAppRegistryPolicy('agent_whatsapp_inbox_registry'),
    check(
      'agent_whatsapp_inbox_state',
      sql`${t.state} in ('waiting', 'claimed', 'reply', 'sending', 'done')`,
    ),
  ],
).enableRLS();

// A content-free receipt survives workspace and chat erasure until Meta's
// retry window ends.
export const agentWhatsAppReceipts = pgTable('agent_whatsapp_receipts', {
  key: text('key').primaryKey(),
  createdAt: createdAt(),
});

// Jobs are a separate lifecycle from extension queue items.
const jobLiveStates = sql`('running','waiting','needs_you')`;

export const jobPlans = pgTable(
  'job_plans',
  {
    id: id(),
    workspaceId: workspaceId(),
    chatId: uuid('chat_id'),
    kind: text('kind').notNull(),
    status: text('status').notNull().default('draft'),
    ownerUserId: uuid('owner_user_id'),
    /** The agent this plan belongs to: its work between conversations (automation-agents §9.2). */
    agentId: uuid('agent_id'),
    activeVersionId: uuid('active_version_id'),
    /** An agent's newest version while its code is checked, and after the check refused it. */
    pendingVersionId: uuid('pending_version_id'),
    feedPosition: bigint('feed_position', { mode: 'bigint' }),
    feedError: text('feed_error'),
    /** Jobs that began to fail with no settled run since; five pause the plan (jobs-upgrade §11.2). */
    failedStreak: integer('failed_streak').notNull().default(0),
    operatorPauses: jsonb('operator_pauses')
      .$type<{ at: string; actor: Actor; reason: string }[]>()
      .notNull()
      .default([]),
    /** Why a paused plan is paused: 'admin' or 'failures'. */
    pausedReason: text('paused_reason'),
    /** Channels a person turned off. A plan that belongs to an agent follows the agent's. */
    channelsOff: text('channels_off').array().notNull().default(sql`'{}'::text[]`),
    stopOnRetirement: boolean('stop_on_retirement').notNull().default(false),
    createdBy: jsonb('created_by').$type<Actor>().notNull(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t): PgTableExtraConfigValue[] => [
    unique().on(t.workspaceId, t.id),
    unique().on(t.workspaceId, t.id, t.kind),
    foreignKey({
      name: 'job_plans_active_version_fk',
      columns: [t.workspaceId, t.id, t.activeVersionId],
      foreignColumns: [jobPlanVersions.workspaceId, jobPlanVersions.planId, jobPlanVersions.id],
    }),
    foreignKey({
      name: 'job_plans_pending_version_fk',
      columns: [t.workspaceId, t.id, t.pendingVersionId],
      foreignColumns: [jobPlanVersions.workspaceId, jobPlanVersions.planId, jobPlanVersions.id],
    }),
    tenantFk(
      'job_plans_agent_fk',
      [t.workspaceId, t.agentId],
      [voiceAgents.workspaceId, voiceAgents.id],
    ),
    // An agent has one plan at a time. An archived one stays for its history.
    uniqueIndex('job_plans_agent_uq')
      .on(t.agentId)
      .where(sql`${t.agentId} is not null and ${t.status}<>'archived'`),
    index('job_plans_agent_idx').on(t.agentId).where(sql`${t.agentId} is not null`),
    check('job_plans_agent_shared', sql`${t.agentId} is null or ${t.kind}='shared'`),
    index('job_plans_active_version_idx')
      .on(t.activeVersionId)
      .where(sql`${t.activeVersionId} is not null`),
    index('job_plans_pending_version_idx')
      .on(t.pendingVersionId)
      .where(sql`${t.pendingVersionId} is not null`),
    check('job_plans_pending_version', sql`${t.pendingVersionId} is null or ${t.kind}='agent'`),
    check(
      'job_plans_kind',
      sql`${t.kind} in ('shared','one_off','agent') and (${t.kind}='one_off')=(${t.ownerUserId} is not null)`,
    ),
    check(
      'job_plans_status',
      sql`${t.status} in ('draft','active','paused','archived')
        and (${t.status} not in ('active','paused') or ${t.activeVersionId} is not null)
        and (${t.status}<>'paused' or ${t.kind} in ('shared','agent'))`,
    ),
    check(
      'job_plans_paused_reason',
      sql`${t.pausedReason} is null or ${t.pausedReason} in ('admin','failures')`,
    ),
    check(
      'job_plans_channels_off',
      sql`${t.channelsOff} <@ array['email','whatsapp','phone']::text[]`,
    ),
    check('job_plans_failed_streak', sql`${t.failedStreak}>=0`),
    check('job_plans_retirement_stop', sql`not ${t.stopOnRetirement} or ${t.status}='archived'`),
    tenantPolicy('job_plans_workspace', t.workspaceId),
  ],
).enableRLS();

export const jobPlanVersions = pgTable(
  'job_plan_versions',
  {
    id: id(),
    workspaceId: workspaceId(),
    planId: uuid('plan_id').notNull(),
    number: integer('number').notNull(),
    name: text('name').notNull(),
    description: text('description'),
    goal: text('goal').notNull(),
    completionCriteria: text('completion_criteria').notNull(),
    /** A plan's program, whole or absent: an agent's version has `definition` in its place. */
    source: text('source'),
    sourceDigest: text('source_digest'),
    sdkVersion: text('sdk_version'),
    inputSchema: jsonb('input_schema').notNull(),
    intentSteps: jsonb('intent_steps'),
    /** What an agent's version runs: instructions and the names of its functions. */
    definition: jsonb('definition'),
    /** The member who saved or last restored an agent's version: its triggers act for them. */
    memberUserId: uuid('member_user_id'),
    grantCeiling: jsonb('grant_ceiling').notNull(),
    limits: jsonb('limits').notNull(),
    recordAction: jsonb('record_action').$type<JobRecordActionConfig>(),
    /** `stopWhen` and `sendGapHours` (jobs-upgrade §10). */
    rules: jsonb('rules').$type<JobPlanRules>(),
    validation: jsonb('validation').notNull().default({ status: 'pending' }),
    note: text('note'),
    consentedBy: uuid('consented_by'),
    consentDigest: text('consent_digest'),
    consentScope: jsonb('consent_scope'),
    consentSourceId: uuid('consent_source_id'),
    consentRequestedBy: jsonb('consent_requested_by').$type<Actor>(),
    consentDeclinedAt: timestamptz('consent_declined_at'),
    consentedAt: timestamptz('consented_at'),
    consentWithdrawnAt: timestamptz('consent_withdrawn_at'),
    approvedBy: jsonb('approved_by').$type<Actor>(),
    approvedAt: timestamptz('approved_at'),
    withdrawnBy: jsonb('withdrawn_by').$type<Actor>(),
    withdrawnAt: timestamptz('withdrawn_at'),
    createdBy: jsonb('created_by').$type<Actor>().notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    unique().on(t.workspaceId, t.planId, t.id),
    unique().on(t.workspaceId, t.planId, t.number),
    /** For the workers' poll: reading `validation` of every version would unpack its code. */
    index('job_versions_pending_idx')
      .on(t.workspaceId, t.planId)
      .where(sql`${t.validation}->>'status'='pending' and ${t.withdrawnAt} is null`),
    tenantFk(
      'job_versions_plan_fk',
      [t.workspaceId, t.planId],
      [jobPlans.workspaceId, jobPlans.id],
    ),
    check('job_version_number', sql`${t.number}>0`),
    check(
      'job_version_runs',
      sql`num_nonnulls(${t.source},${t.sourceDigest},${t.sdkVersion},${t.intentSteps})
        =case when ${t.definition} is null then 4 else 0 end`,
    ),
    check('job_version_name', sql`char_length(${t.name}) between 1 and 60`),
    tenantPolicy('job_versions_workspace', t.workspaceId),
  ],
).enableRLS();

export const jobBulkReviews = pgTable(
  'job_bulk_reviews',
  {
    id: id(),
    workspaceId: workspaceId(),
    planId: uuid('plan_id').notNull(),
    versionId: uuid('version_id').notNull(),
    requesterId: uuid('requester_id').notNull(),
    input: jsonb('input').$type<JobBulkPrepareInput>().notNull(),
    receipt: jsonb('receipt').$type<JobBulkStartReceipt>(),
    expiresAt: timestamptz('expires_at')
      .notNull()
      .default(sql`clock_timestamp()+interval '30 minutes'`),
    createdAt: createdAt(),
  },
  (t) => [
    foreignKey({
      name: 'job_bulk_reviews_version_fk',
      columns: [t.workspaceId, t.planId, t.versionId],
      foreignColumns: [jobPlanVersions.workspaceId, jobPlanVersions.planId, jobPlanVersions.id],
    }).onDelete('cascade'),
    index('job_bulk_reviews_version_idx').on(t.workspaceId, t.planId, t.versionId),
    index('job_bulk_reviews_requester_idx')
      .on(t.workspaceId, t.planId, t.requesterId, t.expiresAt)
      .where(sql`${t.receipt} is null`),
    tenantPolicy('job_bulk_reviews_workspace', t.workspaceId),
  ],
).enableRLS();

export const jobDrafts = pgTable(
  'job_drafts',
  {
    id: id(),
    workspaceId: workspaceId(),
    planId: uuid('plan_id').notNull(),
    versionId: uuid('version_id').notNull(),
    preparedBy: jsonb('prepared_by').$type<Actor>().notNull(),
    memberId: uuid('member_id').notNull(),
    identity: text('identity').notNull(),
    authoringCredential: jsonb('authoring_credential'),
    baseVersionId: uuid('base_version_id'),
    createsPlan: boolean('creates_plan').notNull(),
    predecessorId: uuid('predecessor_id'),
    prepareKey: text('prepare_key'),
    prepareHash: text('prepare_hash'),
    startRequestId: uuid('start_request_id'),
    startInput: jsonb('start_input'),
    startAt: timestamptz('start_at'),
    startZone: text('start_zone'),
    focusRecordId: uuid('focus_record_id'),
    startedJobId: uuid('started_job_id'),
    proposedTriggers: jsonb('proposed_triggers').notNull().default([]),
    appliedTriggers: jsonb('applied_triggers').notNull().default({}),
    routingReview: jsonb('routing_review'),
    cancelledAt: timestamptz('cancelled_at'),
    createdAt: createdAt(),
  },
  (t) => [
    foreignKey({
      name: 'job_drafts_version_fk',
      columns: [t.workspaceId, t.planId, t.versionId],
      foreignColumns: [jobPlanVersions.workspaceId, jobPlanVersions.planId, jobPlanVersions.id],
    }).onDelete('cascade'),
    unique().on(t.versionId, t.workspaceId),
    unique().on(t.workspaceId, t.predecessorId),
    unique().on(t.workspaceId, t.identity, t.prepareKey),
    check(
      'job_drafts_start',
      sql`(${t.startRequestId} is null)=(${t.startInput} is null) and
        (${t.startRequestId} is not null or (${t.startedJobId} is null and ${t.focusRecordId} is null))`,
    ),
    check('job_drafts_prepare_key', sql`(${t.prepareKey} is null)=(${t.prepareHash} is null)`),
    check(
      'job_drafts_start_time',
      sql`(${t.startAt} is null)=(${t.startZone} is null) and
        (${t.startAt} is null or ${t.startRequestId} is not null)`,
    ),
    tenantPolicy('job_drafts_workspace', t.workspaceId),
  ],
).enableRLS();

export const automationRequests = pgTable(
  'automation_requests',
  {
    id: id(),
    workspaceId: workspaceId(),
    ownerId: uuid('owner_id').notNull(),
    origin: jsonb('origin').$type<Actor>().notNull(),
    title: text('title').notNull(),
    intent: text('intent').notNull(),
    revision: uuid('revision').notNull(),
    target: jsonb('target'),
    expectedRevision: text('expected_revision'),
    control: jsonb('control'),
    note: text('note'),
    undo: jsonb('undo'),
    unattendedWindowId: uuid('unattended_window_id'),
    journey: boolean('journey').notNull().default(false),
    undoneAt: timestamptz('undone_at'),
    chatId: uuid('chat_id'),
    controlPlanId: uuid('control_plan_id'),
    jobSetup: jsonb('job_setup'),
    voiceDraftId: uuid('voice_draft_id'),
    voiceReceipt: jsonb('voice_receipt'),
    jobDraftId: uuid('job_draft_id'),
    bulkReviewId: uuid('bulk_review_id'),
    /** The connection it came from, whose trust can take it live (agent-trust spec 11). */
    connection: jsonb('connection'),
    /** A phone number to answer, and a plan that calls with this voice agent, for once it is live. */
    parts: jsonb('parts'),
    /** The person's own yes to this revision: it goes live without the connection's trust. */
    decision: jsonb('decision'),
    /** What is left to do for each part, and what holds it (db/automation-parts.ts). */
    progress: jsonb('progress').$type<SetupProgress>().notNull().default({}),
    /** When the checker next tries to take it live. */
    advanceAt: timestamptz('advance_at'),
    advanceAttempts: integer('advance_attempts').notNull().default(0),
    /** When a trusted connection took it live, and when its person was emailed. */
    liveAt: timestamptz('live_at'),
    notifiedAt: timestamptz('notified_at'),
    cancelledAt: timestamptz('cancelled_at'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    unique().on(t.workspaceId, t.id, t.ownerId),
    index('automation_requests_owner_idx').on(t.workspaceId, t.ownerId, t.updatedAt, t.id),
    index('automation_requests_advance_idx')
      .on(t.advanceAt)
      .where(sql`${t.advanceAt} is not null and ${t.cancelledAt} is null`),
    index('automation_requests_notify_idx')
      .on(t.liveAt)
      .where(sql`${t.liveAt} is not null and ${t.notifiedAt} is null`),
    tenantPolicy('automation_requests_workspace', t.workspaceId),
    pgPolicy('automation_requests_control', {
      for: 'select',
      to: 'retainer_control',
      using: sql`${t.liveAt} is not null`,
    }),
  ],
).enableRLS();

/** "Can act for me" for one connected app, person and workspace (agent-trust spec 5). */
export const agentTrust = pgTable(
  'agent_trust',
  {
    workspaceId: workspaceId(),
    userId: uuid('user_id').notNull(),
    clientId: text('client_id').notNull(),
    trustedAt: timestamptz('trusted_at').notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.workspaceId, t.userId, t.clientId] }),
    foreignKey({
      name: 'agent_trust_consent_fk',
      columns: [t.clientId, t.userId, t.workspaceId],
      foreignColumns: [oauthConsents.clientId, oauthConsents.userId, oauthConsents.referenceId],
    }).onDelete('cascade'),
    // The runtime asks `retainer_agent_trust`, which also locks the row; it never reads this table.
    pgPolicy('agent_trust_control', {
      to: 'retainer_control',
      using: sql`true`,
      withCheck: sql`true`,
    }),
  ],
).enableRLS();

/** A pending access request is emailed once per exact candidate and owner. */
export const automationAccessNotices = pgTable(
  'automation_access_notices',
  {
    workspaceId: workspaceId(),
    candidateId: uuid('candidate_id').notNull(),
    ownerId: uuid('owner_id').notNull(),
    kind: text('kind').notNull(),
    createdAt: createdAt(),
    queuedAt: timestamptz('queued_at'),
  },
  (t) => [
    primaryKey({ columns: [t.workspaceId, t.candidateId, t.ownerId, t.kind] }),
    check('automation_access_notices_kind_ck', sql`${t.kind} in ('job','voice')`),
    index('automation_access_notices_due_idx').on(t.createdAt).where(sql`${t.queuedAt} is null`),
    tenantPolicy('automation_access_notices_workspace', t.workspaceId),
    pgPolicy('automation_access_notices_control', {
      for: 'select',
      to: 'retainer_control',
      using: sql`true`,
    }),
  ],
).enableRLS();

export const automationRequestSteps = pgTable(
  'automation_request_steps',
  {
    id: id(),
    workspaceId: workspaceId(),
    requestId: uuid('request_id').notNull(),
    ownerId: uuid('owner_id').notNull(),
    operation: text('operation').notNull(),
    key: text('key').notNull(),
    payloadDigest: text('payload_digest').notNull(),
    revision: uuid('revision').notNull(),
    actor: jsonb('actor').$type<Actor>().notNull(),
    result: jsonb('result').notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    unique().on(t.workspaceId, t.ownerId, t.operation, t.key),
    foreignKey({
      name: 'automation_request_steps_request_fk',
      columns: [t.workspaceId, t.requestId, t.ownerId],
      foreignColumns: [
        automationRequests.workspaceId,
        automationRequests.id,
        automationRequests.ownerId,
      ],
    }).onDelete('cascade'),
    index('automation_request_steps_revision_idx').on(
      t.workspaceId,
      t.requestId,
      t.ownerId,
      t.revision,
      t.createdAt,
    ),
    tenantPolicy('automation_request_steps_workspace', t.workspaceId),
  ],
).enableRLS();

export const jobPreviews = pgTable(
  'job_previews',
  {
    id: id(),
    workspaceId: workspaceId(),
    planId: uuid('plan_id').notNull(),
    versionId: uuid('version_id').notNull(),
    requesterId: uuid('requester_id').notNull(),
    oauthClient: text('oauth_client'),
    focusRecordId: uuid('focus_record_id'),
    input: jsonb('input'),
    callSample: jsonb('call_sample'),
    permissions: jsonb('permissions').$type<string[]>().notNull(),
    status: text('status').notNull().default('queued'),
    evidence: jsonb('evidence').$type<JobPreviewEvidence>(),
    problems: jsonb('problems').$type<string[]>().notNull().default([]),
    attemptId: uuid('attempt_id'),
    attempts: integer('attempts').notNull().default(0),
    availableAt: timestamptz('available_at').notNull().default(sql`clock_timestamp()`),
    createdAt: createdAt(),
  },
  (t) => [
    foreignKey({
      name: 'job_previews_version_fk',
      columns: [t.workspaceId, t.planId, t.versionId],
      foreignColumns: [jobPlanVersions.workspaceId, jobPlanVersions.planId, jobPlanVersions.id],
    }).onDelete('cascade'),
    index('job_previews_version_idx').on(t.workspaceId, t.planId, t.versionId),
    index('job_previews_due_idx')
      .on(t.availableAt, t.workspaceId)
      .where(sql`${t.status} in ('queued','running')`),
    check(
      'job_previews_status',
      sql`${t.status} in ('queued','running','complete','incomplete','failed')`,
    ),
    check(
      'job_previews_pending',
      sql`(${t.status} in ('queued','running'))=(${t.input} is not null)`,
    ),
    check('job_previews_lease', sql`(${t.status}='running')=(${t.attemptId} is not null)`),
    tenantPolicy('job_previews_workspace', t.workspaceId),
  ],
).enableRLS();

export const jobTriggers = pgTable(
  'job_triggers',
  {
    id: id(),
    workspaceId: workspaceId(),
    planId: uuid('plan_id').notNull(),
    status: text('status').notNull().default('enabled'),
    mode: text('mode').notNull(),
    sourceKind: text('source_kind').notNull(),
    sourceSpec: jsonb('source_spec').notNull(),
    keyMode: text('key_mode'),
    /** An agent's trigger: its name in the definition, and what it does when it fires. */
    name: text('name'),
    action: jsonb('action').$type<Pick<AgentTrigger, 'do' | 'key'>>(),
    /** When an agent's trigger was turned on: nothing from before it starts work. */
    enabledAt: timestamptz('enabled_at').notNull().default(sql`clock_timestamp()`),
    afterPosition: bigint('after_position', { mode: 'bigint' }),
    nextTickAt: timestamptz('next_tick_at'),
    dueAt: timestamptz('due_at'),
    blockedCode: text('blocked_code'),
    createdBy: jsonb('created_by').$type<Actor>().notNull(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    unique().on(t.workspaceId, t.planId, t.id),
    tenantFk(
      'job_triggers_plan_fk',
      [t.workspaceId, t.planId],
      [jobPlans.workspaceId, jobPlans.id],
    ),
    index('job_triggers_due_idx')
      .on(t.workspaceId, t.dueAt)
      .where(sql`${t.status}='enabled' and ${t.dueAt} is not null`),
    uniqueIndex('job_triggers_inbound_line_uq')
      .on(t.workspaceId, sql`(${t.sourceSpec}->>'lineId')`)
      .where(sql`${t.sourceKind}='inbound_call' and ${t.status}='enabled'`),
    uniqueIndex('job_triggers_inbound_plan_uq')
      .on(t.workspaceId, t.planId)
      .where(sql`${t.sourceKind}='inbound_call' and ${t.status}='enabled'`),
    // One agent in a workspace answers new email.
    uniqueIndex('job_triggers_email_uq')
      .on(t.workspaceId)
      .where(sql`${t.sourceKind}='email' and ${t.status}='enabled'`),
    uniqueIndex('job_triggers_name_uq')
      .on(t.workspaceId, t.planId, t.name)
      .where(sql`${t.name} is not null and ${t.status}<>'disabled'`),
    check('job_trigger_named', sql`(${t.name} is null)=(${t.action} is null)`),
    check('job_trigger_status', sql`${t.status} in ('enabled','disabled','blocked')`),
    check(
      'job_trigger_mode',
      sql`(${t.action} is not null and ${t.mode}='start' and ${t.keyMode} in ('record','occurrence')
      and ${t.sourceKind} in ('record_change','schedule','email','whatsapp','phone')
      and (${t.sourceKind} not in ('email','whatsapp','phone') or ${t.keyMode}='occurrence'))
    or ${t.action} is null and ((${t.mode}='wake' and ${t.sourceKind}='record_event' and ${t.keyMode} is null)
    or (${t.mode}='start' and ${t.keyMode} is not null and
    ((${t.sourceKind}='schedule' and ${t.keyMode}=case when ${t.sourceSpec} ? 'records' then 'record' else 'occurrence' end)
      or (${t.sourceKind}='record_change' and ${t.keyMode} in ('record','occurrence'))
      or (${t.sourceKind} in ('record_event','inbound_call') and ${t.keyMode}='record' and ${t.sourceSpec} ? 'focus'))))`,
    ),
    tenantPolicy('job_triggers_workspace', t.workspaceId),
  ],
).enableRLS();

export const jobs = pgTable(
  'jobs',
  {
    id: id(),
    workspaceId: workspaceId(),
    planId: uuid('plan_id').notNull(),
    planKind: text('plan_kind').notNull(),
    versionId: uuid('version_id').notNull(),
    keyMode: text('key_mode').notNull(),
    focusRecordId: uuid('focus_record_id'),
    input: jsonb('input').notNull(),
    state: text('state').notNull(),
    authority: jsonb('authority').notNull(),
    startedBy: jsonb('started_by').$type<Actor>().notNull(),
    startedAt: timestamptz('started_at').notNull().default(sql`clock_timestamp()`),
    expiresAt: timestamptz('expires_at').notNull(),
    startAt: timestamptz('start_at'),
    startZone: text('start_zone'),
    missedStartAcknowledgedAt: timestamptz('missed_start_acknowledged_at'),
    limits: jsonb('limits').notNull(),
    modelFinish: jsonb('model_finish').$type<{ at: string; outcome: string }>(),
    takeoverNeededAt: timestamptz('takeover_needed_at'),
    handover: jsonb('handover').$type<{ runId: string; number: number }>(),
    runsStarted: integer('runs_started').notNull().default(0),
    sendCount: integer('send_count').notNull().default(0),
    /** Failed runs in a row; a settled run clears it. */
    failureStreak: integer('failure_streak').notNull().default(0),
    /** Since when a live job carries the error in `state_reason`; null when it has none. */
    failingSince: timestamptz('failing_since'),
    finalDueAt: timestamptz('final_due_at'),
    finalRunId: uuid('final_run_id'),
    notes: jsonb('notes').notNull().default({}),
    /** The saved summary of the conversation's older messages, with the cursor it covers. */
    conversationSummary: jsonb('conversation_summary'),
    /** What an agent's assignment tells whoever answers if the person calls. */
    callBrief: text('call_brief'),
    timerGeneration: bigint('timer_generation', { mode: 'bigint' }).notNull().default(sql`0`),
    timerAt: timestamptz('timer_at'),
    timerReason: text('timer_reason'),
    nextRunAt: timestamptz('next_run_at'),
    retryAfter: timestamptz('retry_after'),
    /** Set when a person's or an outside delivery joins the inbox; claim orders by it first. */
    urgentAt: timestamptz('urgent_at'),
    nextInboxSeq: bigint('next_inbox_seq', { mode: 'bigint' }).notNull().default(sql`0`),
    endedAt: timestamptz('ended_at'),
    outcome: text('outcome'),
    stateReason: text('state_reason'),
    /** Set on a test of an agent: what it was given and, once it ended, how. Its effects are held. */
    test: jsonb('test'),
  },
  (t): PgTableExtraConfigValue[] => [
    unique().on(t.workspaceId, t.id),
    unique().on(t.workspaceId, t.planId, t.id),
    foreignKey({
      name: 'jobs_plan_fk',
      columns: [t.workspaceId, t.planId, t.planKind],
      foreignColumns: [jobPlans.workspaceId, jobPlans.id, jobPlans.kind],
    }).onDelete('cascade'),
    foreignKey({
      name: 'jobs_version_fk',
      columns: [t.workspaceId, t.planId, t.versionId],
      foreignColumns: [jobPlanVersions.workspaceId, jobPlanVersions.planId, jobPlanVersions.id],
    }),
    foreignKey({
      name: 'jobs_focus_fk',
      columns: [t.workspaceId, t.focusRecordId],
      foreignColumns: [records.workspaceId, records.id],
    }),
    foreignKey({
      name: 'jobs_final_run_fk',
      columns: [t.workspaceId, t.id, t.finalRunId],
      foreignColumns: [jobRuns.workspaceId, jobRuns.jobId, jobRuns.id],
    }),
    index('jobs_plan_idx').on(t.planId),
    index('jobs_version_idx').on(t.versionId),
    index('jobs_final_run_idx').on(t.finalRunId).where(sql`${t.finalRunId} is not null`),
    uniqueIndex('jobs_live_focus_uq')
      .on(t.workspaceId, t.planId, t.focusRecordId)
      .where(sql`${t.keyMode}='record' and ${t.state} in ${jobLiveStates}`),
    uniqueIndex('jobs_one_off_plan_uq')
      .on(t.workspaceId, t.planId)
      .where(sql`${t.planKind}='one_off'`),
    index('jobs_focus_idx').on(t.workspaceId, t.focusRecordId, t.id),
    index('jobs_ready_idx')
      .on(t.workspaceId, t.nextRunAt, t.id)
      .where(sql`${t.nextRunAt} is not null`),
    index('jobs_timer_idx').on(t.workspaceId, t.timerAt, t.id).where(sql`${t.timerAt} is not null`),
    index('jobs_expiry_idx')
      .on(t.workspaceId, t.expiresAt, t.id)
      .where(sql`${t.state} in ${jobLiveStates}`),
    index('jobs_first_start_idx')
      .on(t.startAt, t.workspaceId)
      .where(
        sql`${t.startAt} is not null and ${t.runsStarted}=0 and ${t.state} in ${jobLiveStates}`,
      ),
    check(
      'job_state',
      sql`${t.state} in ('running','waiting','needs_you','done','stopped','expired')`,
    ),
    check(
      'job_failing',
      sql`(${t.failingSince} is not null)=(${t.endedAt} is null and ${t.stateReason} is not null)`,
    ),
    check('job_terminal', sql`(${t.state} in ${jobLiveStates})=(${t.endedAt} is null)`),
    check(
      'job_key_mode',
      sql`${t.keyMode}='occurrence' or (${t.keyMode}='record' and ${t.focusRecordId} is not null)`,
    ),
    check('job_timer_pair', sql`(${t.timerAt} is null)=(${t.timerReason} is null)`),
    check(
      'jobs_start_time',
      sql`(${t.startAt} is null)=(${t.startZone} is null) and
        (${t.startAt} is null or ${t.planKind}='one_off')`,
    ),
    check('job_counters', sql`${t.runsStarted}>=0 and ${t.sendCount}>=0 and ${t.failureStreak}>=0`),
    tenantPolicy('jobs_workspace', t.workspaceId),
  ],
).enableRLS();

export const jobTriggerOccurrences = pgTable(
  'job_trigger_occurrences',
  {
    id: id(),
    workspaceId: workspaceId(),
    planId: uuid('plan_id').notNull(),
    versionId: uuid('version_id').notNull(),
    triggerId: uuid('trigger_id').notNull(),
    /** Absent for an email, whose sender is looked up when the work starts. */
    focusRecordId: uuid('focus_record_id'),
    keyMode: text('key_mode').notNull(),
    /** The event that started this occurrence, for an event start (jobs-upgrade §8). */
    eventId: uuid('event_id'),
    /**
     * Every enabled start trigger of the plan that could take this record when
     * it was captured, `trigger_id` first. The start path tries only these.
     */
    triggerIds: uuid('trigger_ids').array().notNull().default(sql`'{}'::uuid[]`),
    cause: jsonb('cause').$type<string[]>().notNull(),
    causeDepth: integer('cause_depth').notNull(),
    capturedAt: timestamptz('captured_at').notNull().default(sql`clock_timestamp()`),
    routedAt: timestamptz('routed_at'),
  },
  (t) => [
    foreignKey({
      name: 'job_occurrences_version_fk',
      columns: [t.workspaceId, t.planId, t.versionId],
      foreignColumns: [jobPlanVersions.workspaceId, jobPlanVersions.planId, jobPlanVersions.id],
    }).onDelete('cascade'),
    foreignKey({
      name: 'job_occurrences_trigger_fk',
      columns: [t.workspaceId, t.planId, t.triggerId],
      foreignColumns: [jobTriggers.workspaceId, jobTriggers.planId, jobTriggers.id],
    }).onDelete('cascade'),
    check(
      'job_occurrence_subject',
      sql`${t.focusRecordId} is not null or ${t.eventId} is not null`,
    ),
    index('job_occurrences_trigger_idx').on(t.workspaceId, t.planId, t.triggerId),
    index('job_occurrences_version_idx').on(t.versionId),
    index('job_occurrences_due_idx')
      .on(t.workspaceId, t.capturedAt, t.id)
      .where(sql`${t.routedAt} is null`),
    tenantPolicy('job_occurrences_workspace', t.workspaceId),
  ],
).enableRLS();

/**
 * One tick of a sweep: a schedule with a record filter that starts one job
 * per matching record (jobs-upgrade §7.2). The row holds the page cursor and
 * the counts, so a crash resumes from the cursor.
 */
export const jobSweeps = pgTable(
  'job_sweeps',
  {
    id: id(),
    workspaceId: workspaceId(),
    planId: uuid('plan_id').notNull(),
    triggerId: uuid('trigger_id').notNull(),
    tickAt: timestamptz('tick_at').notNull(),
    cursor: uuid('cursor'),
    matched: integer('matched').notNull().default(0),
    started: integer('started').notNull().default(0),
    skippedLive: integer('skipped_live').notNull().default(0),
    skippedStop: integer('skipped_stop').notNull().default(0),
    skippedReentry: integer('skipped_reentry').notNull().default(0),
    capped: integer('capped').notNull().default(0),
    startedAt: timestamptz('started_at').notNull().default(sql`clock_timestamp()`),
    finishedAt: timestamptz('finished_at'),
  },
  (t) => [
    // Leads with the trigger foreign key, so a trigger delete finds its sweeps.
    unique().on(t.workspaceId, t.planId, t.triggerId, t.tickAt),
    foreignKey({
      name: 'job_sweeps_trigger_fk',
      columns: [t.workspaceId, t.planId, t.triggerId],
      foreignColumns: [jobTriggers.workspaceId, jobTriggers.planId, jobTriggers.id],
    }).onDelete('cascade'),
    index('job_sweeps_plan_idx').on(t.workspaceId, t.planId, t.startedAt),
    index('job_sweeps_open_idx').on(t.workspaceId, t.startedAt).where(sql`${t.finishedAt} is null`),
    check(
      'job_sweeps_counts',
      sql`${t.matched}>=0 and ${t.started}>=0 and ${t.skippedLive}>=0 and ${t.skippedStop}>=0
        and ${t.skippedReentry}>=0 and ${t.capped}>=0`,
    ),
    tenantPolicy('job_sweeps_workspace', t.workspaceId),
  ],
).enableRLS();

export const jobRuns = pgTable(
  'job_runs',
  {
    id: id(),
    workspaceId: workspaceId(),
    jobId: uuid('job_id').notNull(),
    /** `run` is a turn of the model or a routine. `call` is a phone call's own lease beside it. */
    kind: text('kind').notNull().default('run'),
    number: integer('number').notNull(),
    /** A call's own bindings, from when it was admitted: the member and the accounts. */
    authority: jsonb('authority'),
    /** Whom a call reaches, as sends name them. Nothing is sent to them while it lasts. */
    targets: text('targets').array(),
    /** The plan version this run used (jobs-upgrade §11.1). */
    versionId: uuid('version_id'),
    state: text('state').notNull(),
    attempt: integer('attempt').notNull().default(1),
    fence: bigint('fence', { mode: 'bigint' }).notNull().default(sql`1`),
    leaseUntil: timestamptz('lease_until'),
    effectsUntil: timestamptz('effects_until'),
    retryUntil: timestamptz('retry_until').notNull(),
    availableAt: timestamptz('available_at').notNull(),
    claimedAt: timestamptz('claimed_at').notNull(),
    finishedAt: timestamptz('finished_at'),
    finalReason: text('final_reason'),
    timerAtClaim: timestamptz('timer_at_claim'),
    timerReasonAtClaim: text('timer_reason_at_claim'),
    notesAtClaim: jsonb('notes_at_claim').notNull(),
    focusAtClaim: uuid('focus_at_claim'),
    cause: jsonb('cause').$type<string[]>().notNull().default([]),
    causeDepth: integer('cause_depth').notNull().default(0),
    reportedEnding: jsonb('reported_ending'),
    reportHash: text('report_hash'),
    settlementResult: jsonb('settlement_result'),
    logLine: text('log_line'),
    changed: boolean('changed'),
    failureCode: text('failure_code'),
    /** Model answers an agent's run saved, over all its attempts. */
    modelAnswers: integer('model_answers').notNull().default(0),
    /** What those answers cost, in US dollars. */
    modelUsd: numeric('model_usd', { precision: 12, scale: 6 }).notNull().default('0'),
    /** The feed position up to which this run was shown each record, by record ID. */
    seenChanges: jsonb('seen_changes').$type<Record<string, string>>().notNull().default({}),
  },
  (t) => [
    unique().on(t.workspaceId, t.jobId, t.id),
    unique().on(t.workspaceId, t.jobId, t.kind, t.number),
    tenantFk('job_runs_job_fk', [t.workspaceId, t.jobId], [jobs.workspaceId, jobs.id]),
    uniqueIndex('job_runs_open_uq')
      .on(t.workspaceId, t.jobId)
      .where(sql`${t.kind}='run' and ${t.state} in ('leased','retry_due')`),
    // While it is there, the assignment is on the line and starts no run.
    uniqueIndex('job_runs_live_call_uq')
      .on(t.workspaceId, t.jobId)
      .where(sql`${t.kind}='call' and ${t.state}='leased'`),
    check(
      'job_run_kind',
      sql`${t.kind} in ('run','call') and num_nonnulls(${t.authority}, ${t.targets})=case when ${t.kind}='call' then 2 else 0 end`,
    ),
    index('job_runs_lease_idx')
      .on(t.workspaceId, t.leaseUntil, t.jobId)
      .where(sql`${t.state}='leased'`),
    check('job_run_state', sql`${t.state} in ('leased','retry_due','settled','failed','fenced')`),
    check(
      'job_run_lease',
      sql`(${t.state}='leased')=(${t.leaseUntil} is not null and ${t.effectsUntil} is not null)`,
    ),
    check('job_run_reason', sql`${t.finalReason} in ('time_limit','run_limit')`),
    check('job_run_model', sql`${t.modelAnswers}>=0 and ${t.modelUsd}>=0`),
    tenantPolicy('job_runs_workspace', t.workspaceId),
  ],
).enableRLS();

/**
 * One answer of an agent's model, saved before anything it asked for is
 * carried out (agents-rebuild §9). Its tool calls are `job_actions` rows,
 * reserved in the same transaction, so there is no second log of effects.
 */
export const jobDecisions = pgTable(
  'job_decisions',
  {
    id: id(),
    workspaceId: workspaceId(),
    jobId: uuid('job_id').notNull(),
    runId: uuid('run_id').notNull(),
    number: integer('number').notNull(),
    message: text('message'),
    /** The ending tool's input, when the model ended the run with this answer. */
    ending: jsonb('ending'),
    /** The last delivery the model had read. A later one needs another answer. */
    inboxSeq: bigint('inbox_seq', { mode: 'bigint' }).notNull(),
    /** What was saved, so a retry of a lost response is told from a different answer. */
    requestHash: text('request_hash').notNull(),
    /** The tokens the model reported for this answer, and what they cost. */
    usage: jsonb('usage'),
    modelUsd: numeric('model_usd', { precision: 12, scale: 6 }).notNull().default('0'),
    createdAt: createdAt(),
  },
  (t) => [
    unique().on(t.workspaceId, t.jobId, t.id),
    // An answer is one of its run: a retried save finds the first by this key.
    unique().on(t.workspaceId, t.runId, t.number),
    check('job_decision_number', sql`${t.number}>0 and ${t.modelUsd}>=0`),
    foreignKey({
      name: 'job_decisions_run_fk',
      columns: [t.workspaceId, t.jobId, t.runId],
      foreignColumns: [jobRuns.workspaceId, jobRuns.jobId, jobRuns.id],
    }).onDelete('cascade'),
    index('job_decisions_run_idx').on(t.runId),
    tenantPolicy('job_decisions_workspace', t.workspaceId),
  ],
).enableRLS();

export const jobActions = pgTable(
  'job_actions',
  {
    id: id(),
    workspaceId: workspaceId(),
    jobId: uuid('job_id').notNull(),
    firstRunId: uuid('first_run_id').notNull(),
    intentKey: text('intent_key').notNull(),
    kind: text('kind').notNull(),
    operation: text('operation').notNull(),
    requestHash: text('request_hash').notNull(),
    request: jsonb('request').notNull(),
    resolvedInput: jsonb('resolved_input'),
    accountBinding: jsonb('account_binding'),
    status: text('status').notNull().default('pending'),
    effectClass: text('effect_class').notNull(),
    dispatchNonce: uuid('dispatch_nonce'),
    dispatchRunId: uuid('dispatch_run_id'),
    dispatchFence: bigint('dispatch_fence', { mode: 'bigint' }),
    dispatchState: text('dispatch_state').notNull().default('reserved'),
    dispatchAt: timestamptz('dispatch_at'),
    /** A test's effect: checked like a real one and kept as a proposal. Nothing was sent or changed. */
    held: boolean('held').notNull().default(false),
    /** When a worker took a function call of the current dispatch. */
    pickedUpAt: timestamptz('picked_up_at'),
    extensionJobId: uuid('extension_job_id'),
    providerIdempotencyKey: text('provider_idempotency_key'),
    providerDraftId: text('provider_draft_id'),
    providerMessageId: text('provider_message_id'),
    providerThreadId: text('provider_thread_id'),
    result: jsonb('result'),
    errorCode: text('error_code'),
    retryOf: uuid('retry_of'),
    /** The model's answer that asked for this, and its place in it. */
    decisionId: uuid('decision_id'),
    position: integer('position'),
    /** The function call this is a step of, and the name its code gives the step. */
    parentId: uuid('parent_id'),
    step: text('step'),
    /** Whom or what it reaches outside. An unresolved action holds back others that share one. */
    targets: text('targets').array().notNull().default(sql`'{}'::text[]`),
    /** The agent tool the model called, and the ID its provider gave the call. Never an identity. */
    tool: text('tool'),
    toolCallId: text('tool_call_id'),
    createdBy: jsonb('created_by').$type<Actor>().notNull(),
    createdAt: createdAt(),
    finishedAt: timestamptz('finished_at'),
  },
  (t): PgTableExtraConfigValue[] => [
    unique().on(t.workspaceId, t.jobId, t.id),
    unique('job_actions_workspace_run_action_uq').on(t.workspaceId, t.firstRunId, t.id),
    unique().on(t.workspaceId, t.jobId, t.intentKey),
    unique().on(t.workspaceId, t.jobId, t.retryOf),
    unique().on(t.extensionJobId),
    foreignKey({
      name: 'job_actions_run_fk',
      columns: [t.workspaceId, t.jobId, t.firstRunId],
      foreignColumns: [jobRuns.workspaceId, jobRuns.jobId, jobRuns.id],
    }).onDelete('cascade'),
    foreignKey({
      name: 'job_actions_retry_fk',
      columns: [t.workspaceId, t.jobId, t.retryOf],
      foreignColumns: [t.workspaceId, t.jobId, t.id],
    }),
    foreignKey({
      name: 'job_actions_decision_fk',
      columns: [t.workspaceId, t.jobId, t.decisionId],
      foreignColumns: [jobDecisions.workspaceId, jobDecisions.jobId, jobDecisions.id],
    }).onDelete('cascade'),
    foreignKey({
      name: 'job_actions_parent_fk',
      columns: [t.workspaceId, t.jobId, t.parentId],
      foreignColumns: [t.workspaceId, t.jobId, t.id],
    }).onDelete('cascade'),
    index('job_actions_decision_idx')
      .on(t.decisionId, t.position)
      .where(sql`${t.decisionId} is not null`),
    index('job_actions_parent_idx').on(t.parentId).where(sql`${t.parentId} is not null`),
    // What may have a result nobody knows. Lists of assignments look for it in every row.
    index('job_actions_unsettled_idx')
      .on(t.workspaceId, t.jobId)
      .where(
        sql`${t.status}='unknown' or (${t.status}='pending' and ${t.dispatchState}='submitted')`,
      ),
    check(
      'job_action_origin',
      sql`(${t.decisionId} is null)=(${t.position} is null) and
        (${t.parentId} is null)=(${t.step} is null) and
        num_nonnulls(${t.decisionId},${t.parentId},${t.retryOf})<=1`,
    ),
    index('job_actions_waiting_function_idx')
      .on(t.workspaceId, t.dispatchAt)
      .where(
        sql`${t.kind}='function' and ${t.status}='pending' and ${t.dispatchState}='submitted' and ${t.pickedUpAt} is null`,
      ),
    index('job_actions_updates_idx')
      .on(t.workspaceId, t.finishedAt.desc(), t.id.desc())
      .where(
        sql`${t.kind}='agent_tool' and ${t.operation}='post_update' and ${t.status}='done' and not ${t.held} and ${t.finishedAt} is not null`,
      ),
    index('job_actions_first_run_idx').on(t.firstRunId),
    index('job_actions_provider_message_idx')
      .on(t.workspaceId, t.providerMessageId)
      .where(sql`${t.providerMessageId} is not null`),
    check(
      'job_action_kind',
      sql`${t.kind} in ('record_write','model','tool','agent_call','call','whatsapp','page_link','function','agent_tool')`,
    ),
    check('job_action_status', sql`${t.status} in ('pending','done','failed','unknown')`),
    check(
      'job_action_dispatch',
      sql`(${t.dispatchState}='reserved' and ${t.dispatchNonce} is null) or
    (${t.dispatchState}='submitted' and ${t.dispatchNonce} is not null and ${t.dispatchRunId} is not null and ${t.dispatchFence} is not null)`,
    ),
    check(
      'job_action_held',
      sql`not ${t.held} or (${t.dispatchState}='reserved' and ${t.status}='done' and
        num_nonnulls(${t.extensionJobId},${t.providerMessageId},${t.providerThreadId})=0)`,
    ),
    tenantPolicy('job_actions_workspace', t.workspaceId),
  ],
).enableRLS();

export const jobDeliveryReceipts = pgTable(
  'job_delivery_receipts',
  {
    id: id(),
    workspaceId: workspaceId(),
    planId: uuid('plan_id').notNull(),
    sourceKind: text('source_kind').notNull(),
    sourceScope: text('source_scope').notNull(),
    sourceId: text('source_id').notNull(),
    requestHash: text('request_hash').notNull(),
    approvalCredentialRef: text('approval_credential_ref'),
    disposition: text('disposition').notNull(),
    ignoredReason: text('ignored_reason'),
    resultJobId: uuid('result_job_id'),
    resultActionId: uuid('result_action_id'),
    acceptedAt: timestamptz('accepted_at').notNull().default(sql`clock_timestamp()`),
  },
  (t) => [
    unique().on(t.workspaceId, t.planId, t.id),
    unique().on(t.workspaceId, t.planId, t.sourceKind, t.sourceScope, t.sourceId),
    tenantFk(
      'job_receipts_plan_fk',
      [t.workspaceId, t.planId],
      [jobPlans.workspaceId, jobPlans.id],
    ),
    foreignKey({
      name: 'job_receipts_job_fk',
      columns: [t.workspaceId, t.planId, t.resultJobId],
      foreignColumns: [jobs.workspaceId, jobs.planId, jobs.id],
    }),
    foreignKey({
      name: 'job_receipts_action_fk',
      columns: [t.workspaceId, t.resultJobId, t.resultActionId],
      foreignColumns: [jobActions.workspaceId, jobActions.jobId, jobActions.id],
    }),
    index('job_receipts_result_job_idx').on(t.resultJobId).where(sql`${t.resultJobId} is not null`),
    index('job_receipts_result_action_idx')
      .on(t.resultActionId)
      .where(sql`${t.resultActionId} is not null`),
    check(
      'job_receipt_disposition',
      sql`${t.disposition} in ('started','delivered','ignored','active_job_conflict')`,
    ),
    check(
      'job_receipts_ignored_reason',
      sql`${t.ignoredReason} is null or ${t.disposition}='ignored'`,
    ),
    tenantPolicy('job_receipts_workspace', t.workspaceId),
  ],
).enableRLS();

export const jobInbox = pgTable(
  'job_inbox',
  {
    id: id(),
    workspaceId: workspaceId(),
    planId: uuid('plan_id').notNull(),
    jobId: uuid('job_id').notNull(),
    receiptId: uuid('receipt_id').notNull(),
    seq: bigint('seq', { mode: 'bigint' }).notNull(),
    kind: text('kind').notNull(),
    payload: jsonb('payload').notNull(),
    cause: jsonb('cause').$type<string[]>().notNull().default([]),
    causeDepth: integer('cause_depth').notNull().default(0),
    receivedAt: timestamptz('received_at').notNull().default(sql`clock_timestamp()`),
    runId: uuid('run_id'),
    handledAt: timestamptz('handled_at'),
  },
  (t) => [
    unique().on(t.workspaceId, t.jobId, t.seq),
    unique().on(t.workspaceId, t.jobId, t.receiptId),
    foreignKey({
      name: 'job_inbox_job_fk',
      columns: [t.workspaceId, t.planId, t.jobId],
      foreignColumns: [jobs.workspaceId, jobs.planId, jobs.id],
    }).onDelete('cascade'),
    foreignKey({
      name: 'job_inbox_receipt_fk',
      columns: [t.workspaceId, t.planId, t.receiptId],
      foreignColumns: [
        jobDeliveryReceipts.workspaceId,
        jobDeliveryReceipts.planId,
        jobDeliveryReceipts.id,
      ],
    }).onDelete('cascade'),
    foreignKey({
      name: 'job_inbox_run_fk',
      columns: [t.workspaceId, t.jobId, t.runId],
      foreignColumns: [jobRuns.workspaceId, jobRuns.jobId, jobRuns.id],
    }),
    index('job_inbox_job_idx').on(t.jobId),
    index('job_inbox_receipt_idx').on(t.receiptId),
    index('job_inbox_run_idx').on(t.runId, t.seq).where(sql`${t.runId} is not null`),
    index('job_inbox_pending_idx')
      .on(t.workspaceId, t.jobId, t.seq)
      .where(sql`${t.handledAt} is null and ${t.runId} is null`),
    check('job_inbox_handled', sql`${t.handledAt} is null or ${t.runId} is not null`),
    tenantPolicy('job_inbox_workspace', t.workspaceId),
  ],
).enableRLS();

export const jobThreads = pgTable(
  'job_threads',
  {
    workspaceId: workspaceId(),
    provider: text('provider').notNull(),
    /** The member's connection, or the installation of a workspace-connected extension. */
    accountId: uuid('account_id').notNull(),
    providerThreadId: text('provider_thread_id').notNull(),
    jobId: uuid('job_id').notNull(),
    /** The send that started or first answered it. Absent when an incoming email did. */
    firstActionId: uuid('first_action_id'),
    /** The account the thread is on, when no action names it. */
    accountBinding: jsonb('account_binding'),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ columns: [t.workspaceId, t.provider, t.accountId, t.providerThreadId] }),
    foreignKey({
      name: 'job_threads_action_fk',
      columns: [t.workspaceId, t.jobId, t.firstActionId],
      foreignColumns: [jobActions.workspaceId, jobActions.jobId, jobActions.id],
    }).onDelete('cascade'),
    tenantFk('job_threads_job_fk', [t.workspaceId, t.jobId], [jobs.workspaceId, jobs.id]),
    index('job_threads_first_action_idx').on(t.firstActionId),
    index('job_threads_job_idx').on(t.jobId),
    check(
      'job_thread_origin',
      sql`${t.firstActionId} is not null or ${t.accountBinding} is not null`,
    ),
    tenantPolicy('job_threads_workspace', t.workspaceId),
  ],
).enableRLS();

/** A time an assignment asked to be woken at. `jobs.timer_at` is the earliest pending one. */
export const jobWakeups = pgTable(
  'job_wakeups',
  {
    id: id(),
    workspaceId: workspaceId(),
    jobId: uuid('job_id').notNull(),
    at: timestamptz('at').notNull(),
    reason: text('reason').notNull(),
    /** The call that set it: the same call asked again gets the same wake-up. */
    actionId: uuid('action_id'),
    createdAt: createdAt(),
    cancelledAt: timestamptz('cancelled_at'),
    firedAt: timestamptz('fired_at'),
  },
  (t) => [
    unique().on(t.workspaceId, t.jobId, t.id),
    unique().on(t.workspaceId, t.actionId),
    tenantFk('job_wakeups_job_fk', [t.workspaceId, t.jobId], [jobs.workspaceId, jobs.id]),
    index('job_wakeups_pending_idx')
      .on(t.workspaceId, t.jobId, t.at)
      .where(sql`${t.cancelledAt} is null and ${t.firedAt} is null`),
    check('job_wakeup_end', sql`${t.cancelledAt} is null or ${t.firedAt} is null`),
    check('job_wakeup_reason', sql`char_length(${t.reason}) between 1 and 4000`),
    tenantPolicy('job_wakeups_workspace', t.workspaceId),
  ],
).enableRLS();

/** A record an assignment asked to be told about when it changes, or comes to match a condition. */
export const jobWatches = pgTable(
  'job_watches',
  {
    id: id(),
    workspaceId: workspaceId(),
    jobId: uuid('job_id').notNull(),
    recordId: uuid('record_id').notNull(),
    /** A filter on the record, keyed by field key. Null fires on any change. */
    condition: jsonb('condition'),
    /** The feed position the watch starts after. */
    seenChangeId: bigint('seen_change_id', { mode: 'bigint' }).notNull(),
    reason: text('reason').notNull(),
    actionId: uuid('action_id'),
    createdAt: createdAt(),
    cancelledAt: timestamptz('cancelled_at'),
    firedAt: timestamptz('fired_at'),
  },
  (t) => [
    unique().on(t.workspaceId, t.jobId, t.id),
    unique().on(t.workspaceId, t.actionId),
    tenantFk('job_watches_job_fk', [t.workspaceId, t.jobId], [jobs.workspaceId, jobs.id]),
    foreignKey({
      name: 'job_watches_record_fk',
      columns: [t.workspaceId, t.recordId],
      foreignColumns: [records.workspaceId, records.id],
    }).onDelete('cascade'),
    index('job_watches_job_idx').on(t.workspaceId, t.jobId),
    // Whole, not only the pending ones: deleting a record looks its watches up here too.
    index('job_watches_record_idx').on(t.workspaceId, t.recordId),
    check('job_watch_end', sql`${t.cancelledAt} is null or ${t.firedAt} is null`),
    check('job_watch_reason', sql`char_length(${t.reason}) between 1 and 4000`),
    tenantPolicy('job_watches_workspace', t.workspaceId),
  ],
).enableRLS();

export const jobQuestions = pgTable(
  'job_questions',
  {
    id: id(),
    workspaceId: workspaceId(),
    jobId: uuid('job_id').notNull(),
    recordId: uuid('record_id'),
    recipientUserId: uuid('recipient_user_id').notNull(),
    question: text('question').notNull(),
    options: jsonb('options').$type<string[]>(),
    answer: jsonb('answer'),
    answeredBy: jsonb('answered_by').$type<Actor>(),
    createdAt: createdAt(),
    closedAt: timestamptz('closed_at'),
  },
  (t) => [
    tenantFk('job_questions_job_fk', [t.workspaceId, t.jobId], [jobs.workspaceId, jobs.id]),
    foreignKey({
      name: 'job_questions_record_fk',
      columns: [t.workspaceId, t.recordId],
      foreignColumns: [records.workspaceId, records.id],
    }),
    index('job_questions_job_idx').on(t.workspaceId, t.jobId),
    index('job_questions_record_idx').on(t.recordId).where(sql`${t.recordId} is not null`),
    uniqueIndex('job_questions_open_uq')
      .on(t.workspaceId, t.jobId)
      .where(sql`${t.closedAt} is null`),
    index('job_questions_recipient_idx')
      .on(t.workspaceId, t.recipientUserId, t.createdAt, t.id)
      .where(sql`${t.closedAt} is null`),
    tenantPolicy('job_questions_workspace', t.workspaceId),
  ],
).enableRLS();

// ---------------------------------------------------------------------------
// Pages (docs/specs/pages.md): HTML documents, their links and the answers.
// Only packages/server/src/pages reads or writes these tables.
// ---------------------------------------------------------------------------

/** A field a page shows: its stable `fields.key`, and its name in `window.retainer.data`. */
export type StoredPageField = { key: string; name: string };

export const pages = pgTable(
  'pages',
  {
    id: id(),
    workspaceId: workspaceId(),
    title: text('title').notNull(),
    html: text('html').notNull(),
    /** The one record type it shows, by universal ID, and the fields its visitors see. */
    objectId: uuid('object_id'),
    fields: jsonb('fields').$type<StoredPageField[]>().notNull().default([]),
    files: jsonb('files').$type<PageFile[]>().notNull().default([]),
    /** The record last previewed, which the next preview shows again. */
    previewedRecordId: uuid('previewed_record_id'),
    revision: integer('revision').notNull().default(1),
    /** The newest version, which new links use; null before the first publish. */
    version: integer('version'),
    /** Whether links open. Kept apart from `version`, so a pause forgets nothing. */
    published: boolean('published').notNull().default(false),
    createdBy: jsonb('created_by').$type<Actor>().notNull(),
    updatedBy: jsonb('updated_by').$type<Actor>().notNull(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    deletedAt: deletedAt(),
    deletedBy: jsonb('deleted_by').$type<Actor>(),
  },
  (t) => [
    unique('pages_workspace_id_key').on(t.workspaceId, t.id),
    check('pages_published', sql`not ${t.published} or ${t.version} is not null`),
    check('pages_deleted_offline', sql`${t.deletedAt} is null or not ${t.published}`),
    index('pages_workspace_created_idx').on(t.workspaceId, t.createdAt, t.id),
    tenantPolicy('pages_workspace', t.workspaceId),
  ],
).enableRLS();

/** An immutable copy of a draft, made by publishing it. */
export const pageVersions = pgTable(
  'page_versions',
  {
    workspaceId: workspaceId(),
    pageId: uuid('page_id').notNull(),
    version: integer('version').notNull(),
    title: text('title').notNull(),
    html: text('html').notNull(),
    objectId: uuid('object_id'),
    fields: jsonb('fields').$type<StoredPageField[]>().notNull().default([]),
    files: jsonb('files').$type<PageFile[]>().notNull().default([]),
    /** The draft revision it copies. */
    revision: integer('revision').notNull(),
    publishedBy: jsonb('published_by').$type<Actor>().notNull(),
    publishedAt: timestamptz('published_at').notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ name: 'page_versions_pkey', columns: [t.workspaceId, t.pageId, t.version] }),
    tenantFk('page_versions_page_fk', [t.workspaceId, t.pageId], [pages.workspaceId, pages.id]),
    index('page_versions_page_idx').on(t.pageId),
    tenantPolicy('page_versions_workspace', t.workspaceId),
  ],
).enableRLS();

/** The files a page's draft or any version uses. While a row is here, the file is kept. */
export const pageFiles = pgTable(
  'page_files',
  {
    workspaceId: workspaceId(),
    pageId: uuid('page_id').notNull(),
    fileId: uuid('file_id').notNull(),
  },
  (t) => [
    primaryKey({ name: 'page_files_pkey', columns: [t.workspaceId, t.pageId, t.fileId] }),
    tenantFk('page_files_page_fk', [t.workspaceId, t.pageId], [pages.workspaceId, pages.id]),
    tenantFk('page_files_file_fk', [t.workspaceId, t.fileId], [files.workspaceId, files.id]),
    index('page_files_file_idx').on(t.workspaceId, t.fileId),
    tenantPolicy('page_files_workspace', t.workspaceId),
  ],
).enableRLS();

export const pageLinks = pgTable(
  'page_links',
  {
    id: id(),
    workspaceId: workspaceId(),
    pageId: uuid('page_id').notNull(),
    /** The capability in the visitor's URL. Recoverable, so a person can copy the link again. */
    token: text('token').notNull(),
    /** Names the link in submission handles without revealing its URL or ID. */
    submitRef: text('submit_ref').notNull(),
    /** Authenticates this link's submission handles, so opening a page writes nothing. */
    submitKey: text('submit_key').notNull(),
    /** The record it shows, read each time it opens. No foreign key: a merged record's link goes on. */
    recordId: uuid('record_id'),
    createdBy: jsonb('created_by').$type<Actor>().notNull(),
    createdAt: createdAt(),
    revokedAt: timestamptz('revoked_at'),
    revokedBy: jsonb('revoked_by').$type<Actor>(),
  },
  (t) => [
    uniqueIndex('page_links_token_key').on(t.token),
    uniqueIndex('page_links_submit_ref_key').on(t.submitRef),
    unique('page_links_workspace_id_key').on(t.workspaceId, t.id),
    // The parent of a submission: its page is always its link's.
    unique('page_links_page_key').on(t.workspaceId, t.pageId, t.id),
    tenantFk('page_links_page_fk', [t.workspaceId, t.pageId], [pages.workspaceId, pages.id]),
    // One open link for each page and record, or for a page that shows none.
    uniqueIndex('page_links_open_key')
      .on(t.pageId, sql`coalesce(${t.recordId}, '00000000-0000-0000-0000-000000000000'::uuid)`)
      .where(sql`${t.revokedAt} is null`),
    index('page_links_record_idx').on(t.workspaceId, t.recordId),
    index('page_links_page_created_idx').on(t.pageId, t.createdAt, t.id),
    tenantPolicy('page_links_workspace', t.workspaceId),
  ],
).enableRLS();

/** A short-lived copy of one revision and its data, for the preview URL. */
export const pagePreviews = pgTable(
  'page_previews',
  {
    id: id(),
    workspaceId: workspaceId(),
    pageId: uuid('page_id').notNull(),
    token: text('token').notNull(),
    html: text('html').notNull(),
    files: jsonb('files').$type<PageFile[]>().notNull().default([]),
    data: jsonb('data').$type<Record<string, unknown>>().notNull(),
    createdBy: jsonb('created_by').$type<Actor>().notNull(),
    createdAt: createdAt(),
    expiresAt: timestamptz('expires_at').notNull(),
  },
  (t) => [
    uniqueIndex('page_previews_token_key').on(t.token),
    tenantFk('page_previews_page_fk', [t.workspaceId, t.pageId], [pages.workspaceId, pages.id]),
    index('page_previews_page_idx').on(t.pageId),
    index('page_previews_expiry_idx').on(t.workspaceId, t.expiresAt),
    tenantPolicy('page_previews_workspace', t.workspaceId),
  ],
).enableRLS();

export const pageSubmissions = pgTable(
  'page_submissions',
  {
    id: id(),
    workspaceId: workspaceId(),
    pageId: uuid('page_id').notNull(),
    version: integer('version').notNull(),
    linkId: uuid('link_id').notNull(),
    /** One render of the page, from its submission handle. */
    attempt: text('attempt').notNull(),
    /** Digest of the ordered name and value pairs: with `attempt`, a retry's identity. */
    digest: text('digest').notNull(),
    answers: jsonb('answers').$type<PageAnswer[]>().notNull(),
    /** What the page's fields held when the answers arrived. */
    data: jsonb('data').$type<Record<string, unknown>>().notNull(),
    /** The server's intake, never the visitor, the recipient or the publisher. */
    receivedBy: jsonb('received_by').$type<Actor>().notNull(),
    receivedAt: timestamptz('received_at').notNull().default(sql`clock_timestamp()`),
    deletedAt: deletedAt(),
    deletedBy: jsonb('deleted_by').$type<Actor>(),
  },
  (t) => [
    unique('page_submissions_retry_key').on(t.linkId, t.attempt, t.digest),
    foreignKey({
      name: 'page_submissions_page_link_fk',
      columns: [t.workspaceId, t.pageId, t.linkId],
      foreignColumns: [pageLinks.workspaceId, pageLinks.pageId, pageLinks.id],
    }).onDelete('cascade'),
    foreignKey({
      name: 'page_submissions_version_fk',
      columns: [t.workspaceId, t.pageId, t.version],
      foreignColumns: [pageVersions.workspaceId, pageVersions.pageId, pageVersions.version],
    }).onDelete('cascade'),
    index('page_submissions_received_idx').on(t.workspaceId, t.receivedAt, t.id),
    index('page_submissions_page_idx').on(t.pageId, t.receivedAt, t.id),
    index('page_submissions_link_idx').on(t.linkId, t.receivedAt, t.id),
    tenantPolicy('page_submissions_workspace', t.workspaceId),
  ],
).enableRLS();
