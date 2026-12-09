import { type ExtensionManifest, runsHostedCode } from '@retainer/extension';
import { ROUTINE_RUNNER_FUNCTION_ID, ROUTINE_RUNNER_REGISTRATION_ID } from '@retainer/shared';
import { importJWK, importPKCS8, importSPKI } from 'jose';
import { z } from 'zod';
import { AgentTaskDispatcher, agentTaskDriver } from '../agent-sessions/dispatch.js';
import { agentMaintenance } from '../agent-sessions/maintenance.js';
import { type Config, EXECUTOR_ROLE, ownerDatabaseUrl, SECRET_BROKER_ROLE } from '../config.js';
import { createSql, type Sql } from '../db/client.js';
import { ExtensionQueue } from '../extension-runtime/queue.js';
import { SecretBroker, SecretCipher } from '../extension-runtime/secrets.js';
import {
  importRunPublicKey,
  MODEL_PROXY_PATH,
  RunTokens,
  runPublicJwkSchema,
} from '../extension-runtime/tokens.js';
import { parseExtensionCatalog } from '../extensions/catalog.js';
import { parseOAuthClients } from '../extensions/oauth-clients.js';
import { Extensions } from '../extensions/service.js';
import { createFileStorage } from '../file-storage/configuration.js';
import type { FileStorage } from '../file-storage/contract.js';
import { log } from '../log.js';
import { recallFrom } from '../recordings/recall.js';
import { expireRoutineTaskWaits } from '../routine-runtime/agent-tasks.js';
import { Webhooks } from '../webhooks/service.js';
import { ChangeMaintenance } from '../worker/changes.js';
import { type Executable, ExecutionRegistry, ExtensionExecutor } from '../worker/extensions.js';
import { FileMaintenance } from '../worker/files.js';
import {
  assertLambdaTarget,
  assertLambdaVersionTarget,
  LambdaDriver,
  LambdaVerifier,
} from '../worker/lambda-driver.js';
import { LauncherDriver } from '../worker/launch-driver.js';
import { localNotesDispatch, notesWorkerFrom } from '../worker/notes-configuration.js';
import { RecordingMaintenance } from '../worker/recordings.js';
import { RoutineExecutor, RoutineMaintenance } from '../worker/routines.js';
import { httpSpeechClient, Transcription } from '../worker/transcription.js';

import { LauncherVerifier } from '../worker/verifier-driver.js';

type TriggerKind = ExtensionManifest['functions'][number]['trigger']['kind'];
const workerTriggers = {
  job: true,
  configure: true,
  install: true,
  uninstall: true,
  connect: true,
  disconnect: true,
  schedule: true,
  change: true,
  tool: true,
  recordButton: true,
} satisfies Record<Exclude<TriggerKind, 'route' | 'serverRoute'>, true>;

/** Compose and hosted change workers share agent maintenance assembly. */
export function configuredAgentMaintenance(config: Config, sql: Sql, discovery: Sql) {
  const driver = agentTaskDriver(config);
  const tasks = driver ? new AgentTaskDispatcher(sql, discovery, driver) : undefined;
  return agentMaintenance(sql, discovery, tasks, (workspace) =>
    expireRoutineTaskWaits(sql, workspace),
  );
}

/** These are operator-provisioned release inputs. Workspace APIs cannot change them. */
/**
 * The run token verifier, and with `signing` its signer, from configuration.
 * Undefined without the run public key.
 */
export async function runTokensFrom(
  config: Config,
  signing: boolean,
): Promise<RunTokens | undefined> {
  if (config.RETAINER_EXTENSION_RUN_PUBLIC_KEY) {
    const publicJwk = runPublicJwkSchema.parse(
      JSON.parse(config.RETAINER_EXTENSION_RUN_PUBLIC_KEY),
    );
    const verificationKey = await importRunPublicKey(config.RETAINER_EXTENSION_RUN_PUBLIC_KEY);
    let signingKey: CryptoKey | undefined;
    if (signing && config.RETAINER_EXTENSION_RUN_PRIVATE_KEY) {
      const privateJwk = runPublicJwkSchema
        .extend({ d: z.string().regex(/^[a-zA-Z0-9_-]{43}$/) })
        .parse(JSON.parse(config.RETAINER_EXTENSION_RUN_PRIVATE_KEY));
      if (privateJwk.x !== publicJwk.x) throw new Error('run key pair differs');
      const imported = await importJWK(privateJwk, 'EdDSA');
      if (imported instanceof Uint8Array) throw new Error('asymmetric run key required');
      const challenge = new TextEncoder().encode('retainer extension signing key preflight');
      const signature = await crypto.subtle.sign('Ed25519', imported, challenge);
      if (!(await crypto.subtle.verify('Ed25519', verificationKey, signature, challenge)))
        throw new Error('run key pair does not verify');
      signingKey = imported;
    }
    const issuer = config.RETAINER_EXTENSION_ISSUER ?? config.RETAINER_PUBLIC_ORIGIN;
    if (!issuer) throw new Error('extension issuer is required');
    return new RunTokens({
      issuer,
      keyId: config.RETAINER_EXTENSION_RUN_KEY_ID,
      verificationKey,
      ...(signingKey ? { signingKey } : {}),
      ...(config.RETAINER_ROUTINE_MODEL_PRIVATE_KEY
        ? {
            routineModelSigningKey: await importPKCS8(
              config.RETAINER_ROUTINE_MODEL_PRIVATE_KEY,
              'EdDSA',
            ),
          }
        : {}),
      ...(config.RETAINER_ROUTINE_MODEL_PUBLIC_KEY
        ? {
            routineModelVerificationKey: await importSPKI(
              config.RETAINER_ROUTINE_MODEL_PUBLIC_KEY,
              'EdDSA',
            ),
          }
        : {}),
    });
  }
  return undefined;
}

/**
 * The transcription step (recording spec §6.2), when this server
 * transcribes: a speech key in this process, or the origin of the function
 * that serves the speech route. The worker mints a speech token per call,
 * so it needs the run signing key.
 */
export function transcriberFrom(
  config: Config,
  sql: Sql,
  storage: FileStorage,
  tokens: RunTokens | undefined,
  notes = false,
): Transcription | undefined {
  if (!config.RETAINER_SPEECH_API_KEY && !config.RETAINER_SPEECH_ORIGIN) return undefined;
  const apiOrigin = config.RETAINER_EXTENSION_API_ORIGIN ?? config.RETAINER_PUBLIC_ORIGIN;
  const origin =
    config.RETAINER_SPEECH_ORIGIN ??
    (apiOrigin ? `${apiOrigin.replace(/\/$/, '')}${MODEL_PROXY_PATH}` : undefined);
  if (!tokens || !config.RETAINER_EXTENSION_RUN_PRIVATE_KEY || !origin) {
    log.error(
      'Recordings will not be transcribed: transcription needs RETAINER_EXTENSION_RUN_PRIVATE_KEY and RETAINER_PUBLIC_ORIGIN (or RETAINER_SPEECH_ORIGIN).',
    );
    return undefined;
  }
  return new Transcription(sql, storage, httpSpeechClient(origin, tokens), {
    send: config.RETAINER_SPEECH_SEND,
    notes,
  });
}

export async function extensionServices(
  config: Config,
  options: { broker?: boolean; workerSql?: Sql; ingressSql?: Sql } = {},
) {
  const owned: Sql[] = [];
  const close = () => Promise.all(owned.map((pool) => pool.end({ timeout: 5 }))).then(() => {});
  try {
    const lambda = config.RETAINER_EXTENSION_DRIVER === 'lambda';
    const verifierConfigured = lambda
      ? config.RETAINER_EXTENSION_VERIFIER_LAMBDA_PREFIX
      : config.RETAINER_EXTENSION_VERIFIER_ORIGIN;
    const catalog = parseExtensionCatalog(config.RETAINER_EXTENSION_CATALOG);
    const oauthClients = parseOAuthClients(
      config.RETAINER_EXTENSION_OAUTH_CLIENTS,
      catalog,
      config.RETAINER_PUBLIC_ORIGIN,
    );
    const tokens = await runTokensFrom(config, !!options.workerSql);
    let broker: SecretBroker | undefined;
    if (options.broker && config.RETAINER_EXTENSION_SECRET_KEYS) {
      const keyring = z
        .strictObject({
          currentVersion: z.string().min(1).max(100),
          keys: z.record(z.string(), z.string()),
        })
        .parse(JSON.parse(config.RETAINER_EXTENSION_SECRET_KEYS));
      const url = config.RETAINER_SECRET_BROKER_DATABASE_URL;
      const pool = url
        ? createSql(url, { max: 2 })
        : createSql(ownerDatabaseUrl(config), { role: SECRET_BROKER_ROLE, max: 2 });
      owned.push(pool);
      broker = new SecretBroker(
        pool,
        new SecretCipher(
          keyring.currentVersion,
          new Map(
            Object.entries(keyring.keys).map(([version, key]) => [
              version,
              Buffer.from(key, 'base64'),
            ]),
          ),
        ),
      );
    }
    const fileStorage = await createFileStorage(config);
    if (config.RETAINER_ROLE === 'files' && !fileStorage)
      throw new Error('file maintenance requires storage configuration');
    const discovery = options.workerSql
      ? config.RETAINER_EXECUTOR_DATABASE_URL
        ? createSql(config.RETAINER_EXECUTOR_DATABASE_URL, { max: 1 })
        : createSql(ownerDatabaseUrl(config), { role: EXECUTOR_ROLE, max: 1 })
      : undefined;
    if (discovery) owned.push(discovery);
    const fileMaintenance =
      fileStorage && options.workerSql && discovery
        ? new FileMaintenance(options.workerSql, discovery, fileStorage)
        : undefined;
    // Recording jobs (recording spec §4.2) run where file maintenance does.
    const notesWorker =
      options.workerSql && !lambda ? notesWorkerFrom(config, options.workerSql, tokens) : undefined;
    const notes = notesWorker ? localNotesDispatch(notesWorker) : undefined;
    const recordingMaintenance =
      fileStorage && options.workerSql && discovery
        ? new RecordingMaintenance(options.workerSql, discovery, fileStorage, {
            recall: recallFrom(config),
            recallLimits: {
              maxBytes: config.RETAINER_RECORDING_MAX_BYTES,
              quotaBytes: config.RETAINER_RECORDING_QUOTA_BYTES,
            },
            transcriber: transcriberFrom(config, options.workerSql, fileStorage, tokens, !!notes),
            notes,
          })
        : undefined;
    const executableEntries: unknown = config.RETAINER_EXTENSION_EXECUTABLES
      ? JSON.parse(config.RETAINER_EXTENSION_EXECUTABLES)
      : undefined;
    if (executableEntries !== undefined && !Array.isArray(executableEntries))
      throw new Error('invalid executable registry');
    const registry = executableEntries
      ? new ExecutionRegistry(executableEntries as Executable[])
      : undefined;
    const routineRunner = registry?.find(ROUTINE_RUNNER_REGISTRATION_ID);
    const routinesAvailable = !!tokens && routineRunner?.functionId === ROUTINE_RUNNER_FUNCTION_ID;
    const activationReady = new Set<string>();
    if (tokens && registry) {
      for (const release of catalog.runnable()) {
        if (!release.runtimeEnabled || !runsHostedCode(release.manifest)) continue;
        for (const fn of release.manifest.functions) {
          if (['route', 'serverRoute'].includes(fn.trigger.kind)) {
            if (
              (!lambda && !verifierConfigured) ||
              !release.manifest.webhooks?.some((hook) => hook.verifierFunctionId === fn.universalId)
            )
              throw new Error('verifier runtime is unavailable');
          } else if (!Object.hasOwn(workerTriggers, fn.trigger.kind)) {
            throw new Error('trigger runtime is unavailable');
          }
          const executable = registry.lookup(
            release.manifest.universalId,
            release.digest,
            fn.universalId,
          );
          const prefix = ['route', 'serverRoute'].includes(fn.trigger.kind)
            ? config.RETAINER_EXTENSION_VERIFIER_LAMBDA_PREFIX
            : config.RETAINER_EXTENSION_LAMBDA_PREFIX;
          // All roles validate immutable ARN shape. Namespace checks additionally
          // use this process's own prefix, without requiring the other role's prefix.
          if (lambda) {
            assertLambdaVersionTarget(executable.driverTarget);
            if (prefix) assertLambdaTarget(executable.driverTarget, prefix);
          }
          if (
            executable.handlerDigest !== fn.handlerDigest ||
            executable.packageDigest !== release.manifest.packageDigest
          )
            throw new Error('release executable differs from catalog');
        }
        activationReady.add(release.digest);
      }
    }
    // Known only where this process loads the executable registry; elsewhere
    // availability is the catalog's alone (docs/extensions-execution.md).
    const activation =
      tokens && config.RETAINER_EXTENSION_EXECUTABLES ? activationReady : undefined;
    const changeQueue =
      catalog
        .list()
        .some((release) => release.manifest.functions.some((fn) => fn.trigger.kind === 'change')) &&
      options.workerSql
        ? new ExtensionQueue(
            options.workerSql,
            catalog.runtime,
            {
              queued: 10000,
              kvBytes: 1048576,
              changesPerMinute: config.RETAINER_TRIGGER_ENQUEUES_PER_MINUTE,
            },
            activation,
          )
        : undefined;
    let webhooks: Webhooks | undefined;
    if (options.ingressSql && (lambda || verifierConfigured)) {
      if (
        !broker ||
        (!lambda && !config.RETAINER_VERIFIER_TOKEN) ||
        !config.RETAINER_PUBLIC_ORIGIN ||
        !config.RETAINER_EXTENSION_EXECUTABLES
      )
        throw new Error('webhook ingress configuration is incomplete');
      if (!lambda && config.RETAINER_VERIFIER_TOKEN === config.RETAINER_LAUNCHER_TOKEN)
        throw new Error('verifier and executor credentials must differ');
      const entries: unknown = JSON.parse(config.RETAINER_EXTENSION_EXECUTABLES);
      if (!Array.isArray(entries)) throw new Error('invalid verifier registry');
      webhooks = new Webhooks({
        sql: options.ingressSql,
        catalog,
        broker,
        registry: new ExecutionRegistry(entries as Executable[]),
        driver: lambda
          ? new LambdaVerifier(
              config.RETAINER_EXTENSION_VERIFIER_LAMBDA_PREFIX,
              undefined,
              options.ingressSql,
            )
          : new LauncherVerifier(
              config.RETAINER_EXTENSION_VERIFIER_ORIGIN as string,
              config.RETAINER_VERIFIER_TOKEN as string,
            ),
        publicOrigin: config.RETAINER_PUBLIC_ORIGIN,
        rateLimit: config.RETAINER_WEBHOOK_RATE_LIMIT,
        activation,
      });
    }
    let executor: ExtensionExecutor | undefined;
    if (options.workerSql && registry) {
      if (
        !tokens ||
        !config.RETAINER_EXTENSION_RUN_PRIVATE_KEY ||
        (!lambda && (!config.RETAINER_EXTENSION_LAUNCHER_ORIGIN || !config.RETAINER_LAUNCHER_TOKEN))
      )
        throw new Error('executor configuration is incomplete');
      const discoverySql = discovery as Sql;
      const apiOrigin = config.RETAINER_EXTENSION_API_ORIGIN ?? config.RETAINER_PUBLIC_ORIGIN;
      if (!apiOrigin) throw new Error('executor API origin is required');
      executor = new ExtensionExecutor({
        sql: options.workerSql,
        discoverySql,
        catalog,
        registry,
        tokens,
        driver: lambda
          ? new LambdaDriver(config.RETAINER_EXTENSION_LAMBDA_PREFIX, undefined, options.workerSql)
          : new LauncherDriver(
              config.RETAINER_EXTENSION_LAUNCHER_ORIGIN as string,
              config.RETAINER_LAUNCHER_TOKEN as string,
            ),
        ...(lambda ? { concurrency: config.RETAINER_EXECUTOR_CONCURRENCY } : {}),
        apiOrigin,
        ...(config.RETAINER_MODEL_ORIGIN ? { modelOrigin: config.RETAINER_MODEL_ORIGIN } : {}),
        owner: `executor-${crypto.randomUUID()}`,
        activation: activationReady,
        // Automatic upgrades run where the deployed releases are known.
        upgrades: new Extensions(options.workerSql, catalog, broker, activationReady),
      });
    }
    // Routines (routines spec §6.1): matching runs in change maintenance; the
    // runs execute only where the routine runner bundle is deployed.
    const routineMaintenance =
      options.workerSql && discovery
        ? new RoutineMaintenance(options.workerSql, discovery, routinesAvailable)
        : undefined;
    let routineExecutor: RoutineExecutor | undefined;
    if (options.workerSql && discovery && tokens && routinesAvailable) {
      const apiOrigin = config.RETAINER_EXTENSION_API_ORIGIN ?? config.RETAINER_PUBLIC_ORIGIN;
      if (apiOrigin && config.RETAINER_EXTENSION_RUN_PRIVATE_KEY)
        routineExecutor = new RoutineExecutor({
          sql: options.workerSql,
          discoverySql: discovery,
          tokens,
          driver: lambda
            ? new LambdaDriver(
                config.RETAINER_EXTENSION_LAMBDA_PREFIX,
                undefined,
                options.workerSql,
              )
            : new LauncherDriver(
                config.RETAINER_EXTENSION_LAUNCHER_ORIGIN as string,
                config.RETAINER_LAUNCHER_TOKEN as string,
              ),
          executable: routineRunner,
          apiOrigin,
          owner: `routines-${crypto.randomUUID()}`,
          config: {
            catalog: catalog.runtime,
            modelAvailable: !!(config.RETAINER_MODEL_API_KEY || config.RETAINER_MODEL_ORIGIN),
          },
        });
    }
    // Without an executor (standalone apps only), change maintenance runs the
    // automatic upgrades the executor would.
    const changeMaintenance =
      options.workerSql && discovery
        ? new ChangeMaintenance(
            options.workerSql,
            discovery,
            changeQueue,
            executor ? undefined : new Extensions(options.workerSql, catalog, broker, activation),
            routineMaintenance,
            configuredAgentMaintenance(config, options.workerSql, discovery),
          )
        : undefined;
    return {
      catalog,
      oauthClients,
      tokens,
      broker,
      webhooks,
      executor,
      activationReady,
      activation,
      fileStorage,
      fileMaintenance,
      recordingMaintenance,
      changeMaintenance,
      routineExecutor,
      routinesAvailable,
      close,
    };
  } catch {
    await close();
    // Never include raw configuration, key material, connection URLs or parse errors.
    throw new Error(
      'invalid extension runtime configuration; check catalog, OAuth clients, keyring, run keys, executor and file storage settings',
    );
  }
}
