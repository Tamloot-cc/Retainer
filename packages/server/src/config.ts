import { createHash } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { isRdsIamUrl, rdsIamEndpoint } from '@retainer/agent/rds-iam';
import { RECALL_REGIONS, SIGN_IN_PROVIDERS, type SignInProvider } from '@retainer/shared';
import { z } from 'zod';
import { hostnameOf } from './hostname.js';
import { LOG_LEVELS } from './log.js';

export const publicOriginSchema = z
  .url()
  .refine((value) => {
    if (!URL.canParse(value)) return false;
    const url = new URL(value);
    return (
      ['http:', 'https:'].includes(url.protocol) &&
      !url.username &&
      !url.password &&
      url.pathname === '/' &&
      !url.search &&
      !url.hash
    );
  }, 'use an http(s) origin without credentials, a path, query or fragment')
  .transform((value) => new URL(value).origin);

const LOOPBACK = /^(?:localhost|127\.0\.0\.1|\[::1\])$|\.localhost$/;

/** An origin that serves other people's HTML: HTTPS, except on this machine. */
const pagesOriginSchema = publicOriginSchema.refine(
  (value) => value.startsWith('https:') || LOOPBACK.test(new URL(value).hostname),
  'use https, or http on localhost',
);

/**
 * The role the API and workers run as (created by drizzle/0001_security.sql).
 * It owns no tables and has no BYPASSRLS, so row-level security applies.
 */
export const RUNTIME_ROLE = 'retainer_app';

/**
 * The role account work runs as (drizzle/0027_accounts_security.sql): the
 * account tables, workspaces and API keys, and seeding by switching to the
 * runtime role. No BYPASSRLS and no DDL.
 */
export const CONTROL_ROLE = 'retainer_control';
export const SECRET_BROKER_ROLE = 'retainer_secret_broker';
export const EXECUTOR_ROLE = 'retainer_executor';
/** The workspace agent's store role (agent spec §3.2): DML on the `mastra` schema only. */
export const MASTRA_ROLE = 'retainer_mastra';
/** Each role with its own login, and the setting that holds its database URL. */
export const ROLE_LOGIN_URLS = [
  [RUNTIME_ROLE, 'RETAINER_RUNTIME_DATABASE_URL'],
  [CONTROL_ROLE, 'RETAINER_CONTROL_DATABASE_URL'],
  [SECRET_BROKER_ROLE, 'RETAINER_SECRET_BROKER_DATABASE_URL'],
  [EXECUTOR_ROLE, 'RETAINER_EXECUTOR_DATABASE_URL'],
  [MASTRA_ROLE, 'RETAINER_MASTRA_DATABASE_URL'],
] as const;
export const DEFAULT_NOTES_QUOTA = { perDay: 500, perMonth: 5000 } as const;

export const emptyToUndefined = (value: unknown) => (value === '' ? undefined : value);

/** The decoded password of a database URL. */
export const passwordOf = (url: string) => decodeURIComponent(new URL(url).password);
const userOf = (url: string) => decodeURIComponent(new URL(url).username);

function validIamUrl(value: string): boolean {
  try {
    rdsIamEndpoint(value);
    return true;
  } catch {
    return false;
  }
}

/** A database URL that logs in as `role` with IAM or a SCRAM password. */
const loginUrl = (role: string) =>
  z.preprocess(
    emptyToUndefined,
    z
      .url()
      .refine((value) => URL.canParse(value) && userOf(value) === role, {
        message: `log in as ${role}`,
      })
      .refine(
        (value) => {
          if (!URL.canParse(value)) return false;
          if (!isRdsIamUrl(value)) return /^[\x21-\x7e]+$/.test(passwordOf(value));
          return validIamUrl(value);
        },
        {
          message:
            'include a password of printable ASCII without spaces or a passwordless postgres+iam URL',
        },
      )
      .optional(),
  );

const recallWebhookSecret = z.preprocess(
  emptyToUndefined,
  z
    .string()
    .regex(/^whsec_[A-Za-z0-9+/]+={0,2}$/)
    .optional(),
);

const configSchema = z
  .object({
    RETAINER_PUBLIC_ORIGIN: z.preprocess(emptyToUndefined, publicOriginSchema.optional()),
    /** Where Pages serves author HTML (docs/specs/pages.md §9). Unset, Pages stays offline. */
    RETAINER_PAGES_ORIGIN: z.preprocess(emptyToUndefined, pagesOriginSchema.optional()),
    RETAINER_SMTP_URL: z.preprocess(emptyToUndefined, z.url({ protocol: /^smtps?$/ }).optional()),
    RETAINER_MAIL_FROM: z.preprocess(emptyToUndefined, z.string().trim().min(1).optional()),
    RETAINER_WEB_DIR: z.string().optional(),
    RETAINER_FILE_STORAGE: z.preprocess(emptyToUndefined, z.enum(['local', 's3']).optional()),
    RETAINER_FILE_PUBLIC_ORIGIN: z.preprocess(emptyToUndefined, publicOriginSchema.optional()),
    RETAINER_FILE_CONTROL_ORIGIN: z.preprocess(emptyToUndefined, publicOriginSchema.optional()),
    RETAINER_FILE_EXECUTION_ORIGIN: z.preprocess(emptyToUndefined, publicOriginSchema.optional()),
    RETAINER_FILE_SIGNING_KEY: z.preprocess(emptyToUndefined, z.string().optional()),
    RETAINER_FILE_STORAGE_ID: z.string().default('local-v1'),
    RETAINER_FILE_S3_BUCKET: z.preprocess(emptyToUndefined, z.string().optional()),
    RETAINER_FILE_QUOTA_BYTES: z.coerce
      .number()
      .int()
      .positive()
      .max(1099511627776)
      .default(1073741824),
    /**
     * The migration role, which owns the tables. Migrations, boot tasks and the
     * operator CLI connect with it. Without RETAINER_RUNTIME_DATABASE_URL the
     * API and workers connect with it too and switch to the runtime role.
     */
    DATABASE_URL: z.preprocess(
      emptyToUndefined,
      z
        .url()
        .refine((value) => !isRdsIamUrl(value) || validIamUrl(value), {
          message: 'use a valid passwordless postgres+iam URL',
        })
        .optional(),
    ),
    /**
     * A login as the runtime role itself, for the API and workers (accounts
     * spec 4.9), so their connections can never act as the owner. The owner
     * provisions the login on boot or migration. Password URLs use printable
     * ASCII for SCRAM; hosted postgres+iam URLs use RDS IAM authentication.
     */
    RETAINER_RUNTIME_DATABASE_URL: loginUrl(RUNTIME_ROLE),
    /**
     * A login as the control role, for account work (accounts spec 4.9). Like
     * the runtime login, the owner sets its password on boot or migration.
     * Without it, account work connects as the owner and switches role.
     */
    RETAINER_CONTROL_DATABASE_URL: loginUrl(CONTROL_ROLE),
    RETAINER_SECRET_BROKER_DATABASE_URL: loginUrl(SECRET_BROKER_ROLE),
    RETAINER_EXECUTOR_DATABASE_URL: loginUrl(EXECUTOR_ROLE),
    /**
     * A login as `retainer_mastra` (agent spec §3.2, D8): the agent runtime's
     * only database credential, and the API's read-only store for the chat
     * read endpoint. The owner sets its password on boot or migration.
     */
    RETAINER_MASTRA_DATABASE_URL: loginUrl(MASTRA_ROLE),
    RETAINER_AGENT_WHATSAPP_PHONE_NUMBER_ID: z.preprocess(
      emptyToUndefined,
      z.string().regex(/^\d+$/).optional(),
    ),
    RETAINER_AGENT_WHATSAPP_BUSINESS_NUMBER: z.preprocess(
      emptyToUndefined,
      z
        .string()
        .regex(/^\d{6,15}$/)
        .optional(),
    ),
    RETAINER_AGENT_WHATSAPP_ACCESS_TOKEN: z.preprocess(
      emptyToUndefined,
      z.string().min(1).optional(),
    ),
    RETAINER_AGENT_WHATSAPP_FUNCTION: z.preprocess(emptyToUndefined, z.string().min(1).optional()),
    RETAINER_AGENT_WHATSAPP_APP_SECRET: z.preprocess(
      emptyToUndefined,
      z.string().min(1).optional(),
    ),
    RETAINER_AGENT_WHATSAPP_VERIFY_TOKEN: z.preprocess(
      emptyToUndefined,
      z.string().min(1).optional(),
    ),
    RETAINER_AGENT_WHATSAPP_TEMPLATE: z.preprocess(
      emptyToUndefined,
      z
        .string()
        .regex(/^[a-z0-9_]+$/)
        .optional(),
    ),
    RETAINER_AGENT_WHATSAPP_LANGUAGE: z.preprocess(
      emptyToUndefined,
      z.string().min(1).default('en_US'),
    ),
    RETAINER_AGENT_WHATSAPP_DIGEST_KEY: z.preprocess(
      emptyToUndefined,
      z.string().min(32).optional(),
    ),
    /**
     * The secret the API and the agent runtime share (agent spec §7.3). Unset
     * turns the workspace agent off: chats answer 503 agent_unavailable.
     */
    RETAINER_AGENT_RUNTIME_SECRET: z.preprocess(
      emptyToUndefined,
      z.string().min(32, 'use at least 32 characters').optional(),
    ),
    /** Hosted: the agent function URL's origin, which clients stream from (agent spec §13). */
    RETAINER_VOICE_RUNTIME_SECRET: z.preprocess(emptyToUndefined, z.string().min(32).optional()),
    RETAINER_VOICE_PUBLIC_ORIGIN: z.preprocess(emptyToUndefined, publicOriginSchema.optional()),
    RETAINER_VOICE_MODEL: z.preprocess(
      emptyToUndefined,
      z
        .string()
        .regex(/^openai\/[a-zA-Z0-9_.-]+$/)
        .optional(),
    ),
    RETAINER_VOICE_DEFAULT_VOICE: z.string().default('gleam'),
    RETAINER_VOICE_ALLOWED_VOICES: z
      .string()
      .default(
        'gleam,pearl,quartz,ripple,halo,vesper,willow,stone,meridian,beacon,delta,cinder,marin,cedar',
      ),
    RETAINER_TWILIO_ACCOUNT_SID: z.preprocess(
      emptyToUndefined,
      z
        .string()
        .regex(/^AC[a-fA-F0-9]{32}$/)
        .optional(),
    ),
    RETAINER_TWILIO_AUTH_TOKEN: z.preprocess(emptyToUndefined, z.string().min(16).optional()),
    /** Cloudflare Turnstile keys for voice agents' public web links. */
    /**
     * Reverse proxies in front of a self-hosted server that append to
     * X-Forwarded-For. With N, the client address is the Nth entry from the
     * right; 0 (the default) uses the connection's address.
     */
    RETAINER_TRUSTED_PROXY_HOPS: z.coerce.number().int().min(0).max(5).default(0),
    RETAINER_TURNSTILE_SITE_KEY: z.preprocess(emptyToUndefined, z.string().min(1).optional()),
    RETAINER_TURNSTILE_SECRET: z.preprocess(emptyToUndefined, z.string().min(1).optional()),
    RETAINER_CUSTOMER_DEPLOYMENT_CALL_MINUTES: z.coerce.number().int().positive().default(1200),
    /** WhatsApp replies a UTC day, across every workspace (spec §12). */
    RETAINER_CUSTOMER_DEPLOYMENT_REPLIES: z.coerce.number().int().positive().default(5000),
    RETAINER_CUSTOMER_CALL_MINUTES: z.coerce.number().int().positive().default(120),
    RETAINER_CUSTOMER_SIMULTANEOUS_CALLS: z.coerce.number().int().positive().default(3),
    /** Calls agents place (outbound spec §9): the ring time, and who listens for mailboxes. */
    RETAINER_CUSTOMER_OUTBOUND_RING_SECONDS: z.coerce.number().int().min(5).max(120).default(30),
    RETAINER_CUSTOMER_OUTBOUND_DETECTION: z.enum(['twilio', 'off']).default('twilio'),
    RETAINER_CUSTOMER_REPLIES: z.coerce.number().int().positive().default(500),
    RETAINER_CUSTOMER_WRITES: z.coerce.number().int().positive().default(10),
    RETAINER_CUSTOMER_CREATES: z.coerce.number().int().positive().default(3),
    RETAINER_AGENT_ORIGIN: z.preprocess(emptyToUndefined, publicOriginSchema.optional()),
    /** Self-hosted: the agent container the server forwards a chat's stream to (agent spec §13). */
    RETAINER_AGENT_UPSTREAM: z.preprocess(emptyToUndefined, z.url().optional()),
    /**
     * Hosted: the `agents` function's name or ARN (`lambda/agents.ts`), invoked
     * asynchronously for one assignment when it is started or told something
     * (agents-rebuild-step-1 §10). Without it the function's schedule finds the
     * assignment. Self-hosted, the worker does.
     */
    RETAINER_AGENTS_FUNCTION: z.preprocess(
      emptyToUndefined,
      z
        .string()
        .regex(
          /^(arn:aws:lambda:[a-z0-9-]+:\d{12}:function:)?[A-Za-z0-9_-]{1,64}(:[A-Za-z0-9_$-]+)?$/,
        )
        .optional(),
    ),
    /**
     * Hosted: the `agent` function's name or ARN, invoked asynchronously with
     * each task job (agent spec §9.3, §13). Self-hosted, task jobs go to
     * RETAINER_AGENT_UPSTREAM.
     */
    RETAINER_AGENT_FUNCTION: z.preprocess(
      emptyToUndefined,
      z
        .string()
        .regex(
          /^(arn:aws:lambda:[a-z0-9-]+:\d{12}:function:)?[A-Za-z0-9_-]{1,64}(:[A-Za-z0-9_$-]+)?$/,
        )
        .optional(),
    ),
    /**
     * Hosted: the `executor` function's name or ARN. The API invokes it
     * asynchronously after queuing an extension job, so a pressed button starts
     * within seconds instead of at the next minute's pass (Retainer#147).
     */
    RETAINER_EXECUTOR_FUNCTION: z.preprocess(
      emptyToUndefined,
      z
        .string()
        .regex(
          /^(arn:aws:lambda:[a-z0-9-]+:\d{12}:function:)?[A-Za-z0-9_-]{1,64}(:[A-Za-z0-9_$-]+)?$/,
        )
        .optional(),
    ),
    /** Hosted Twilio and Turnstile egress for voice agents (lambda/customer-egress.ts). */
    RETAINER_CUSTOMER_EGRESS_FUNCTION: z.preprocess(
      emptyToUndefined,
      z
        .string()
        .regex(
          /^(arn:aws:lambda:[a-z0-9-]+:\d{12}:function:)?[A-Za-z0-9_-]{1,64}(:[A-Za-z0-9_$-]+)?$/,
        )
        .optional(),
    ),
    /**
     * The Resend team's receiving domain, which addresses chosen for Resend Inbox
     * are on (docs/specs/extensions-resend-inbox.md §11). Setup accepts only an
     * `inbox.…` domain. Not a secret; the key stays with the launcher.
     */
    RESEND_INBOX_DOMAIN: z.preprocess(
      emptyToUndefined,
      z
        .string()
        .trim()
        .toLowerCase()
        .max(253)
        .regex(
          /^inbox(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?){2,}$/,
          'use a domain that starts with inbox.',
        )
        .optional(),
    ),
    /** Hosted Kapso HTTPS egress. The API has no direct route to the internet. */
    RETAINER_WHATSAPP_KAPSO_FUNCTION: z.preprocess(
      emptyToUndefined,
      z
        .string()
        .regex(
          /^(arn:aws:lambda:[a-z0-9-]+:\d{12}:function:)?[A-Za-z0-9_-]{1,64}(:[A-Za-z0-9_$-]+)?$/,
        )
        .optional(),
    ),
    RETAINER_AGENT_PERSON_DAILY_STEPS: z.coerce.number().int().min(1).default(2000),
    RETAINER_AGENT_WORKSPACE_DAILY_STEPS: z.coerce.number().int().min(1).default(20000),
    RETAINER_EXECUTOR_CONCURRENCY: z.coerce.number().int().min(1).max(32).default(8),
    RETAINER_JOB_ENDING_SECRET: z.preprocess(emptyToUndefined, z.string().min(32).optional()),
    /**
     * Agents of the rebuild (docs/specs/agents-rebuild-step-1.md). Off by
     * default: with it off no route, worker or tool of theirs exists.
     */
    RETAINER_AGENTS: z
      .preprocess(emptyToUndefined, z.enum(['true', 'false']).default('false'))
      .transform((value) => value === 'true'),
    /** Live job runs at a time in one workspace (jobs-upgrade §11.4). Raise it only on a measurement. */
    RETAINER_JOBS_CONCURRENCY: z.coerce.number().int().min(1).max(32).default(4),
    RETAINER_EXTENSION_DRIVER: z.enum(['launcher', 'lambda']).default('launcher'),
    RETAINER_EXTENSION_LAMBDA_PREFIX: z.preprocess(
      emptyToUndefined,
      z
        .string()
        .regex(/^arn:aws:lambda:[a-z0-9-]+:\d{12}:function:[A-Za-z0-9_-]{1,64}$/)
        .optional(),
    ),
    RETAINER_EXTENSION_VERIFIER_LAMBDA_PREFIX: z.preprocess(
      emptyToUndefined,
      z
        .string()
        .regex(/^arn:aws:lambda:[a-z0-9-]+:\d{12}:function:[A-Za-z0-9_-]{1,64}$/)
        .optional(),
    ),
    RETAINER_EXTENSION_CATALOG: z.preprocess(emptyToUndefined, z.string().max(2097152).optional()),
    RETAINER_EXTENSION_EXECUTABLES: z.preprocess(
      emptyToUndefined,
      z.string().max(2097152).optional(),
    ),
    RETAINER_EXTENSION_CATALOG_FILE: z.preprocess(
      emptyToUndefined,
      z.string().min(1).max(4096).optional(),
    ),
    RETAINER_EXTENSION_EXECUTABLES_FILE: z.preprocess(
      emptyToUndefined,
      z.string().min(1).max(4096).optional(),
    ),
    RETAINER_EXTENSION_CATALOG_SHA256: z.preprocess(
      emptyToUndefined,
      z
        .string()
        .regex(/^[a-f0-9]{64}$/)
        .optional(),
    ),
    RETAINER_EXTENSION_EXECUTABLES_SHA256: z.preprocess(
      emptyToUndefined,
      z
        .string()
        .regex(/^[a-f0-9]{64}$/)
        .optional(),
    ),
    RETAINER_EXTENSION_RUN_PUBLIC_KEY: z.preprocess(emptyToUndefined, z.string().optional()),
    RETAINER_EXTENSION_RUN_PRIVATE_KEY: z.preprocess(emptyToUndefined, z.string().optional()),
    RETAINER_EXTENSION_RUN_KEY_ID: z.string().default('v1'),
    RETAINER_EXTENSION_API_ORIGIN: z.preprocess(emptyToUndefined, publicOriginSchema.optional()),
    RETAINER_EXTENSION_ISSUER: z.preprocess(emptyToUndefined, publicOriginSchema.optional()),
    RETAINER_EXTENSION_SECRET_KEYS: z.preprocess(emptyToUndefined, z.string().optional()),
    /**
     * Operator OAuth clients for member connections, by registration universal
     * ID (Tamloot connect spec 4.1). Holds client secrets; never logged.
     */
    RETAINER_EXTENSION_OAUTH_CLIENTS: z.preprocess(
      emptyToUndefined,
      z.string().max(65536).optional(),
    ),
    RETAINER_EXTENSION_LAUNCHER_ORIGIN: z.preprocess(
      emptyToUndefined,
      publicOriginSchema.optional(),
    ),
    RETAINER_LAUNCHER_TOKEN: z.preprocess(emptyToUndefined, z.string().min(32).optional()),
    RETAINER_EXTENSION_VERIFIER_ORIGIN: z.preprocess(
      emptyToUndefined,
      publicOriginSchema.optional(),
    ),
    RETAINER_VERIFIER_TOKEN: z.preprocess(emptyToUndefined, z.string().min(32).optional()),
    /**
     * Retainer's Anthropic key for extension model calls (model calls spec
     * 2). Only the model proxy reads it; without it the proxy answers
     * `503 model_unavailable`. On the hosted service only the `model`
     * function has it.
     */
    RETAINER_MODEL_API_KEY: z.preprocess(emptyToUndefined, z.string().min(1).optional()),
    /**
     * Shows that a usage report came from the hosted `model` function (spec
     * 3.6). Set on it and on the `extensions` function; unset, the report
     * route is not mounted.
     */
    RETAINER_MODEL_USAGE_SECRET: z.preprocess(
      emptyToUndefined,
      z.string().min(32, 'use at least 32 characters').optional(),
    ),
    /**
     * The model proxy's base URL that runs receive as `model.origin`: the
     * hosted `model` function's URL. Defaults to the execution API origin
     * plus `/v1/extensions/runtime/model`, the self-hosted proxy.
     */
    RETAINER_MODEL_ORIGIN: z.preprocess(emptyToUndefined, z.url().optional()),
    /** Where the proxy forwards model requests; Anthropic's API unless a test fakes it. */
    RETAINER_MODEL_UPSTREAM_ORIGIN: z.preprocess(
      emptyToUndefined,
      publicOriginSchema.default('https://api.anthropic.com/'),
    ),
    /**
     * Recording and transcription (docs/specs/recording.md §13). Without a
     * speech key, recordings are stored and logged with no transcript.
     */
    RETAINER_SPEECH_API_KEY: z.preprocess(emptyToUndefined, z.string().optional()),
    /** Checks that a speech webhook delivery is the provider's (§6.2). */
    RETAINER_SPEECH_WEBHOOK_SECRET: z.preprocess(emptyToUndefined, z.string().optional()),
    /** The provider account's webhook every request names, so a shared account delivers to it alone. */
    RETAINER_SPEECH_WEBHOOK_ID: z.preprocess(emptyToUndefined, z.string().max(200).optional()),
    /** `bytes`: the transcribe job sends the audio itself, for storage the provider cannot reach (§5.6). */
    RETAINER_SPEECH_SEND: z.enum(['address', 'bytes']).default('address'),
    /**
     * Where the speech route is served, when not in this process: the hosted
     * `model` function's URL. Setting it turns transcription on without a key here.
     */
    RETAINER_SPEECH_ORIGIN: z.preprocess(emptyToUndefined, z.url().optional()),
    /** Where speech requests go; ElevenLabs unless a test fakes it. */
    RETAINER_SPEECH_UPSTREAM_ORIGIN: z.preprocess(
      emptyToUndefined,
      publicOriginSchema.default('https://api.elevenlabs.io/'),
    ),
    /** Hosted: upload allocation and retrieval through the private Lambda API endpoint. */
    RETAINER_RECALL_UPLOAD_FUNCTION: z.preprocess(
      emptyToUndefined,
      z
        .string()
        .regex(/^[A-Za-z0-9_-]{1,64}$/)
        .optional(),
    ),
    RETAINER_RECALL_API_KEY: z.preprocess(emptyToUndefined, z.string().optional()),
    RETAINER_RECALL_REGION: z.preprocess(emptyToUndefined, z.enum(RECALL_REGIONS).optional()),
    RETAINER_RECALL_WEBHOOK_SECRET: recallWebhookSecret,
    RETAINER_RECALL_WEBHOOK_PREVIOUS_SECRET: recallWebhookSecret,
    /** An explicit loopback-only fake provider for local integration tests. */
    RETAINER_RECALL_TEST_ORIGIN: z.preprocess(
      emptyToUndefined,
      publicOriginSchema.refine((value) => /^http:\/\/127\.0\.0\.1:[0-9]+$/.test(value)).optional(),
    ),
    /** One recording's limit: 300 MiB. */
    RETAINER_RECORDING_MAX_BYTES: z.coerce
      .number()
      .int()
      .positive()
      .max(1073741824)
      .default(314572800),
    /** Stored audio per workspace: 10 GiB, about 350 hours. */
    RETAINER_RECORDING_QUOTA_BYTES: z.coerce
      .number()
      .int()
      .positive()
      .max(1099511627776)
      .default(10737418240),
    /** Hosted notes setup model credentials. The API signs; the proxy and usage route verify. */
    RETAINER_NOTES_SETUP_MODEL_PRIVATE_KEY: z.preprocess(emptyToUndefined, z.string().optional()),
    RETAINER_NOTES_SETUP_MODEL_PUBLIC_KEY: z.preprocess(emptyToUndefined, z.string().optional()),
    RETAINER_JOB_MODEL: z.preprocess(
      emptyToUndefined,
      z.string().min(1).max(200).default('claude-opus-5-6'),
    ),
    RETAINER_JOB_MODEL_CALLS_PER_DAY: z.preprocess(
      emptyToUndefined,
      z.coerce.number().int().min(0).max(1000000).default(1000),
    ),
    RETAINER_NOTES_MODEL: z.string().min(1).max(200).default('claude-sonnet-5-6'),
    RETAINER_NOTES_RUNS_PER_DAY: z.coerce
      .number()
      .int()
      .positive()
      .default(DEFAULT_NOTES_QUOTA.perDay),
    RETAINER_NOTES_RUNS_PER_MONTH: z.coerce
      .number()
      .int()
      .positive()
      .default(DEFAULT_NOTES_QUOTA.perMonth),
    RETAINER_NOTES_FUNCTION: z.preprocess(emptyToUndefined, z.string().min(1).optional()),
    RETAINER_NOTES_MODEL_FUNCTION: z.preprocess(emptyToUndefined, z.string().min(1).optional()),
    RETAINER_WEBHOOK_RATE_LIMIT: z.coerce.number().int().min(1).max(10000).default(100),
    /** New change-trigger jobs per installation per minute; the excess waits (extensions §9.4). */
    RETAINER_TRIGGER_ENQUEUES_PER_MINUTE: z.coerce.number().int().min(1).max(100000).default(500),
    /**
     * `control` serves only /account: sign-in and account management. `all`
     * serves everything, including /account in accounts mode.
     */
    RETAINER_ROLE: z
      .enum(['api', 'worker', 'control', 'extensions', 'files', 'all'])
      .default('all'),
    /**
     * Turns on accounts mode (accounts spec 4.1): people sign in with Google,
     * Microsoft or a passkey. Signs session cookies, so changing it signs
     * everyone out. The API checks cookies with it; the code that signs people
     * in also needs a Google or Microsoft client below.
     */
    RETAINER_AUTH_SECRET: z.preprocess(
      emptyToUndefined,
      z.string().min(32, 'use at least 32 characters').optional(),
    ),
    /** The Google OAuth client people sign in with in accounts mode. */
    RETAINER_GOOGLE_CLIENT_ID: z.preprocess(emptyToUndefined, z.string().optional()),
    RETAINER_GOOGLE_CLIENT_SECRET: z.preprocess(emptyToUndefined, z.string().optional()),
    /**
     * The Microsoft app people sign in with in accounts mode: work, school and
     * personal accounts (tenant `common`). Off unless both are set.
     */
    RETAINER_MICROSOFT_CLIENT_ID: z.preprocess(emptyToUndefined, z.string().optional()),
    RETAINER_MICROSOFT_CLIENT_SECRET: z.preprocess(emptyToUndefined, z.string().optional()),
    /**
     * Requests each workspace may make per minute through /v1 and /mcp, past
     * which it gets a 429 (accounts spec 4.8). 0 turns it off. Unset: 600 in
     * accounts mode, where anyone can sign up, and off in key mode.
     */
    RETAINER_RATE_LIMIT_PER_MINUTE: z.preprocess(
      emptyToUndefined,
      z.coerce.number().int().min(0).optional(),
    ),
    /**
     * AWS Lambda only: the secret CloudFront sends as `x-retainer-edge-secret`.
     * When set, the api and control functions refuse requests without it and
     * take the caller's address from `CloudFront-Viewer-Address`
     * (lambda/edge.ts).
     */
    RETAINER_EDGE_SECRET: z.preprocess(
      emptyToUndefined,
      z.string().min(32, 'use at least 32 characters').optional(),
    ),
    PORT: z.coerce.number().int().positive().default(8787),
    LOG_LEVEL: z.enum(LOG_LEVELS).default('info'),
    /** How often the consolidator runs per workspace (4.2). */
    RETAINER_CONSOLIDATE_INTERVAL_MINUTES: z.coerce.number().int().positive().default(60),
    /**
     * Database connections each API process opens. The container serves many
     * requests at once; a Lambda instance serves one, so the AWS deployment
     * sets this low to keep the total under the database's limit.
     */
    RETAINER_DB_POOL_MAX: z.coerce.number().int().positive().default(10),
  })
  // Each function holds only its own login: the control function on AWS has
  // the control URL alone (accounts spec 4.6).
  .refine(
    (config) =>
      config.DATABASE_URL ||
      config.RETAINER_RUNTIME_DATABASE_URL ||
      config.RETAINER_CONTROL_DATABASE_URL,
    {
      path: ['DATABASE_URL'],
      message: 'set DATABASE_URL, RETAINER_RUNTIME_DATABASE_URL or RETAINER_CONTROL_DATABASE_URL',
    },
  )
  .refine(
    (config) => {
      const urls = ROLE_LOGIN_URLS.map(([, key]) => config[key]);
      return (
        !urls.some((url) => url && isRdsIamUrl(url)) ||
        [...urls, config.DATABASE_URL].every((url) => !url || isRdsIamUrl(url))
      );
    },
    {
      path: ['DATABASE_URL'],
      message: 'switch all configured database logins, including the owner, to IAM together',
    },
  )
  .refine((config) => !config.RETAINER_GOOGLE_CLIENT_ID === !config.RETAINER_GOOGLE_CLIENT_SECRET, {
    path: ['RETAINER_GOOGLE_CLIENT_ID'],
    message: 'set RETAINER_GOOGLE_CLIENT_ID and RETAINER_GOOGLE_CLIENT_SECRET together',
  })
  .refine((config) => !config.RETAINER_GOOGLE_CLIENT_ID || config.RETAINER_AUTH_SECRET, {
    path: ['RETAINER_AUTH_SECRET'],
    message: 'a Google client needs RETAINER_AUTH_SECRET too (accounts mode)',
  })
  .refine(
    (config) => !config.RETAINER_MICROSOFT_CLIENT_ID === !config.RETAINER_MICROSOFT_CLIENT_SECRET,
    {
      path: ['RETAINER_MICROSOFT_CLIENT_ID'],
      message: 'set RETAINER_MICROSOFT_CLIENT_ID and RETAINER_MICROSOFT_CLIENT_SECRET together',
    },
  )
  .refine(
    (config) =>
      !config.RETAINER_PAGES_ORIGIN ||
      hostnameOf(config.RETAINER_PAGES_ORIGIN) !==
        hostnameOf(config.RETAINER_PUBLIC_ORIGIN ?? 'http://localhost'),
    {
      path: ['RETAINER_PAGES_ORIGIN'],
      message: 'use a hostname of its own: another port still shares the app’s cookies',
    },
  )
  .refine((config) => !config.RETAINER_MICROSOFT_CLIENT_ID || config.RETAINER_AUTH_SECRET, {
    path: ['RETAINER_AUTH_SECRET'],
    message: 'a Microsoft client needs RETAINER_AUTH_SECRET too (accounts mode)',
  });

export type Config = z.infer<typeof configSchema>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  // Jobs used the same model settings as Routines before the upgrade.
  const parsed = configSchema.safeParse({
    ...env,
    RETAINER_JOB_MODEL: env.RETAINER_JOB_MODEL || env.RETAINER_ROUTINE_MODEL,
    RETAINER_JOB_MODEL_CALLS_PER_DAY:
      env.RETAINER_JOB_MODEL_CALLS_PER_DAY || env.RETAINER_ROUTINE_MODEL_CALLS_PER_DAY,
  });
  if (!parsed.success) {
    const problems = parsed.error.issues
      .map((issue) => `  ${issue.path.join('.')}: ${issue.message}`)
      .join('\n');
    throw new Error(`Invalid configuration:\n${problems}`);
  }
  const config = parsed.data;
  if (config.RETAINER_EXTENSION_DRIVER === 'lambda') {
    const job = config.RETAINER_EXTENSION_LAMBDA_PREFIX;
    const verifier = config.RETAINER_EXTENSION_VERIFIER_LAMBDA_PREFIX;
    if (job && verifier && (job.startsWith(verifier) || verifier.startsWith(job)))
      throw new Error('Lambda job and verifier prefixes must not overlap');
  }
  // Operator-owned immutable release files avoid large manifests in small environment blocks.
  // Never accept these paths from an installation request or evaluate package code here.
  for (const [value, path] of [
    ['RETAINER_EXTENSION_CATALOG', 'RETAINER_EXTENSION_CATALOG_FILE'],
    ['RETAINER_EXTENSION_EXECUTABLES', 'RETAINER_EXTENSION_EXECUTABLES_FILE'],
  ] as const) {
    const file = config[path];
    if (file) {
      if (config[value]) throw new Error(`set only one of ${value} and ${path}`);
      try {
        const stat = statSync(file);
        if (!stat.isFile() || stat.size > 2097152) throw new Error('invalid release file');
        const bytes = readFileSync(file);
        if (bytes.length > 2097152) throw new Error('invalid release file');
        config[value] = bytes.toString('utf8');
      } catch {
        throw new Error(`cannot load bounded operator release configuration: ${path}`);
      }
    }
    const expected =
      value === 'RETAINER_EXTENSION_CATALOG'
        ? config.RETAINER_EXTENSION_CATALOG_SHA256
        : config.RETAINER_EXTENSION_EXECUTABLES_SHA256;
    if (
      expected &&
      (!config[value] || createHash('sha256').update(config[value]).digest('hex') !== expected)
    )
      throw new Error(`operator release configuration digest mismatch: ${value}`);
  }
  return config;
}

/**
 * The migration role's URL, for code that owns the database: migrations,
 * boot tasks and the operator CLI. The api and consolidate functions on AWS
 * are not given it.
 */
export function ownerDatabaseUrl(config: Config): string {
  if (!config.DATABASE_URL) {
    throw new Error('DATABASE_URL is required here: migrations and operator commands need it.');
  }
  return config.DATABASE_URL;
}

/** Accounts mode's default rate limit per workspace (accounts spec 4.8). */
export const DEFAULT_RATE_LIMIT_PER_MINUTE = 600;

/**
 * Requests per minute each workspace may make, or 0 for no limit. A
 * self-hosted install in key mode that sets nothing behaves as before.
 */
export function rateLimitPerMinute(config: Config): number {
  return (
    config.RETAINER_RATE_LIMIT_PER_MINUTE ??
    (accountsMode(config) ? DEFAULT_RATE_LIMIT_PER_MINUTE : 0)
  );
}

/**
 * Where people reach Retainer in accounts mode: `RETAINER_PUBLIC_ORIGIN`, or
 * this machine's port. `/account` issues OAuth tokens for this origin's `/mcp`
 * and the API checks them for it, so both must use this one function.
 */
export function accountsOrigin(config: Config): string {
  return config.RETAINER_PUBLIC_ORIGIN ?? `http://localhost:${config.PORT}`;
}

/** Accounts mode: people sign in with Google, Microsoft or a passkey (accounts spec 4.1). */
export function accountsMode(config: Config): boolean {
  return config.RETAINER_AUTH_SECRET !== undefined;
}

export type OAuthClient = { clientId: string; clientSecret: string };

export type AccountsConfig = {
  secret: string;
  /** At least one is set. */
  google?: OAuthClient;
  microsoft?: OAuthClient;
};

/**
 * What signing people in needs. Code that serves /account calls this at
 * startup, so a half-configured install refuses to start instead of quietly
 * running without sign-in. Google, Microsoft or both: a person's first
 * sign-in is through one of them (passkeys come after).
 */
export function accountsConfig(config: Config): AccountsConfig {
  const secret = config.RETAINER_AUTH_SECRET;
  const google = client(config.RETAINER_GOOGLE_CLIENT_ID, config.RETAINER_GOOGLE_CLIENT_SECRET);
  const microsoft = client(
    config.RETAINER_MICROSOFT_CLIENT_ID,
    config.RETAINER_MICROSOFT_CLIENT_SECRET,
  );
  if (!secret || (!google && !microsoft)) {
    throw new Error(
      'Accounts mode needs RETAINER_AUTH_SECRET and a sign-in provider: ' +
        'RETAINER_GOOGLE_CLIENT_ID and RETAINER_GOOGLE_CLIENT_SECRET, ' +
        'RETAINER_MICROSOFT_CLIENT_ID and RETAINER_MICROSOFT_CLIENT_SECRET, or both. ' +
        'Set the secret and at least one provider, or none of them to stay in key mode.',
    );
  }
  return { secret, ...(google ? { google } : {}), ...(microsoft ? { microsoft } : {}) };
}

const client = (clientId?: string, clientSecret?: string): OAuthClient | undefined =>
  clientId && clientSecret ? { clientId, clientSecret } : undefined;

/** The providers an accounts config turns on, in the sign-in page's order. */
export function signInProviders(config: AccountsConfig): SignInProvider[] {
  return SIGN_IN_PROVIDERS.filter((provider) => config[provider]);
}

/** The workspace agent's settings for the API (agent spec §6.1, §10.1, §13). */
export function agentApiConfig(config: Config) {
  return {
    runtimeSecret: config.RETAINER_AGENT_RUNTIME_SECRET,
    origin: config.RETAINER_AGENT_ORIGIN,
    upstream: config.RETAINER_AGENT_UPSTREAM,
    readStoreUrl: config.RETAINER_MASTRA_DATABASE_URL,
    personDailySteps: config.RETAINER_AGENT_PERSON_DAILY_STEPS,
    workspaceDailySteps: config.RETAINER_AGENT_WORKSPACE_DAILY_STEPS,
    tasks: !!(config.RETAINER_AGENT_FUNCTION || config.RETAINER_AGENT_UPSTREAM),
  };
}

/** Customer runtimes share the agent's configured text host and its credential. */
export type VerifyCustomerChallenge = (
  token: string,
  remoteIp: string | undefined,
) => Promise<boolean>;

export function customerApiConfig(config: Config, verify?: VerifyCustomerChallenge) {
  const siteKey = config.RETAINER_TURNSTILE_SITE_KEY;
  const secret = config.RETAINER_TURNSTILE_SECRET;
  const turnstile = siteKey
    ? verify
      ? { siteKey, verify }
      : secret
        ? { siteKey, secret }
        : undefined
    : undefined;
  const voice =
    config.RETAINER_VOICE_RUNTIME_SECRET &&
    config.RETAINER_VOICE_PUBLIC_ORIGIN &&
    config.RETAINER_VOICE_MODEL;
  return {
    pagesOrigin: config.RETAINER_PAGES_ORIGIN,
    ...(voice && {
      voice: {
        secret: config.RETAINER_VOICE_RUNTIME_SECRET as string,
        origin: config.RETAINER_VOICE_PUBLIC_ORIGIN as string,
        model: {
          provider: 'openai',
          model: voice.slice('openai/'.length),
          voice: config.RETAINER_VOICE_DEFAULT_VOICE,
        },
        voices: config.RETAINER_VOICE_ALLOWED_VOICES.split(',')
          .map((voice) => voice.trim())
          .filter(Boolean),
      },
    }),
    ...(config.RETAINER_TWILIO_ACCOUNT_SID &&
      config.RETAINER_TWILIO_AUTH_TOKEN && {
        twilio: {
          accountSid: config.RETAINER_TWILIO_ACCOUNT_SID,
          authToken: config.RETAINER_TWILIO_AUTH_TOKEN,
        },
      }),
    ...(turnstile && { turnstile }),
    outbound: {
      ringSeconds: config.RETAINER_CUSTOMER_OUTBOUND_RING_SECONDS,
      detection: config.RETAINER_CUSTOMER_OUTBOUND_DETECTION === 'twilio',
    },
    limits: {
      callMinutes: config.RETAINER_CUSTOMER_CALL_MINUTES,
      deploymentCallMinutes: config.RETAINER_CUSTOMER_DEPLOYMENT_CALL_MINUTES,
      deploymentReplies: config.RETAINER_CUSTOMER_DEPLOYMENT_REPLIES,
      simultaneousCalls: config.RETAINER_CUSTOMER_SIMULTANEOUS_CALLS,
      replies: config.RETAINER_CUSTOMER_REPLIES,
      writes: config.RETAINER_CUSTOMER_WRITES,
      creates: config.RETAINER_CUSTOMER_CREATES,
    },
    speechAvailable: !!(config.RETAINER_SPEECH_API_KEY || config.RETAINER_SPEECH_ORIGIN),
  };
}

/** The client address behind `hops` trusted proxies that append to X-Forwarded-For. */
export function forwardedClient(header: string | undefined, hops: number) {
  if (!hops || !header) return undefined;
  const entries = header
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean);
  return entries.length >= hops ? entries[entries.length - hops] : undefined;
}

export function mailConfigured(settings: Pick<Config, 'RETAINER_SMTP_URL' | 'RETAINER_MAIL_FROM'>) {
  return Boolean(settings.RETAINER_SMTP_URL && settings.RETAINER_MAIL_FROM);
}

/** The origin operator notices link to, or undefined when outbound mail is off. */
export function mailOrigin(config: Config) {
  return mailConfigured(config) ? accountsOrigin(config) : undefined;
}
