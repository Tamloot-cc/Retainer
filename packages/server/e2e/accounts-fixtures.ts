import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { serve } from '@hono/node-server';
import { type BrowserContext, test as base, expect } from '@playwright/test';
import { createAgentApp } from '@retainer/agent/runtime';
import { checkJobPlan } from '@retainer/runner/job';
import { generateKeyPair } from 'jose';
import postgres from 'postgres';
import { FakeAnthropic } from '../../agent/test/fake-anthropic.js';
import { previewJobPlan } from '../../runner/src/job-preview.js';
import { createAccountsServer } from '../src/accounts/index.js';
import { createApp } from '../src/api/app.js';
import { withPagesHost } from '../src/api/pages-host.js';
import { createJobsApi } from '../src/api/routes/jobs-service.js';
import { GoLive } from '../src/automations/go-live.js';
import { FeatureBuilds } from '../src/builds/service.js';
import { CONTROL_ROLE, loadConfig } from '../src/config.js';
import { createSql, RUNTIME_ROLE } from '../src/db/client.js';
import { RunTokens } from '../src/extension-runtime/tokens.js';
import { ExtensionCatalog } from '../src/extensions/catalog.js';
import { jobSdkDescription } from '../src/jobs/check.js';
import { processJobPreview } from '../src/jobs/previews.js';
import { Jobs } from '../src/jobs/service.js';
import { CustomerConversations } from '../src/voice-agents/conversation.js';
import { VoiceAgents } from '../src/voice-agents/service.js';
import { RUNTIME_SECRET } from '../test/helpers/agent.js';
import { phoneWorld } from '../test/helpers/agent-calls.js';
import { extensionFixture } from '../test/helpers/extensions.js';
import {
  type FakeMicrosoft,
  MICROSOFT_SETTINGS,
  startFakeMicrosoft,
} from '../test/helpers/microsoft.js';
import { fetchClientMetadata } from '../test/helpers/oauth.js';
import { type InitialView, selectInitialView } from './view-fixture.js';

/**
 * Accounts mode in the browser (accounts spec 8: Browser layer): the API,
 * /account and the built web app on one origin, with a fake Google that
 * trusts the ID token, which is the profile as JSON, and a fake Microsoft
 * the browser really goes to and comes back from (test/helpers/microsoft.ts).
 * The origin is `localhost`, because passkeys refuse an IP address.
 */

const AUTH_SECRET = 'browser-auth-secret-0123456789abcdef0123456789';

export type Profile = { sub?: string; email: string; name: string };

export const test = base.extend<
  {
    initialView: InitialView;
    /** False runs the server with Google alone, as before Microsoft sign-in. */
    withMicrosoft: boolean;
    standaloneOAuth: boolean;
    hostedOnboarding: boolean;
    platformAdmin: boolean;
    jobsAuthoring: boolean;
    phoneFixture: boolean;
    pagesFixture: boolean;
    whatsappFixture: boolean;
    /** Agents are on, over the made-up world of the database tests. */
    agentsFixture: boolean;
    accounts: {
      url: string;
      /** The Pages address (`pagesFixture`): 127.0.0.1, a host apart from the app's localhost. */
      pagesUrl: string;
      owner: ReturnType<typeof createSql>;
      /** Signs a browser context in with Google, as the web app's redirect would. */
      signIn: (context: BrowserContext, profile: Profile) => Promise<void>;
      /** The fake Microsoft, when it is on. */
      microsoft: FakeMicrosoft | null;
      anthropic?: FakeAnthropic;
      /** `agentsFixture`: sign in as its `ada` or `eve`. Nothing it does reaches anybody. */
      agentWorld?: Awaited<ReturnType<typeof phoneWorld>>;
      lastWhatsAppCode: () => string | undefined;
      checkJobDrafts: (workspaceId: string) => Promise<void>;
      runJobPreview: (workspaceId: string) => Promise<boolean>;
      call: (
        workspaceId: string,
        from: string,
        to: string,
      ) => Promise<{ id: string; outcome: string | null | undefined }>;
      standalone: { clientId: string; registrationId: string; redirectUri: string } | null;
    };
  },
  { fakeAnthropic: FakeAnthropic }
>({
  initialView: ['off', { option: true }],
  context: async ({ context, initialView }, use) => {
    await selectInitialView(context, initialView);
    await use(context);
  },
  // Mastra reuses the provider across tests in one worker.
  fakeAnthropic: [
    // biome-ignore lint/correctness/noEmptyPattern: Playwright reads fixture dependencies from the pattern.
    async ({}, use) => {
      const fake = await new FakeAnthropic().start();
      try {
        await use(fake);
      } finally {
        await fake.stop();
      }
    },
    { scope: 'worker' },
  ],
  withMicrosoft: [true, { option: true }],
  standaloneOAuth: [false, { option: true }],
  hostedOnboarding: [false, { option: true }],
  platformAdmin: [false, { option: true }],
  jobsAuthoring: [false, { option: true }],
  phoneFixture: [false, { option: true }],
  pagesFixture: [false, { option: true }],
  whatsappFixture: [false, { option: true }],
  agentsFixture: [false, { option: true }],
  accounts: async (
    {
      browserName: _browserName,
      initialView,
      withMicrosoft,
      standaloneOAuth,
      hostedOnboarding,
      platformAdmin,
      jobsAuthoring,
      phoneFixture,
      pagesFixture,
      whatsappFixture,
      agentsFixture,
      fakeAnthropic,
    },
    use,
  ) => {
    const microsoft = withMicrosoft ? await startFakeMicrosoft() : null;
    const adminUrl = process.env.DATABASE_URL;
    if (!adminUrl) throw new Error('DATABASE_URL is required');
    const name = `retainer_browser_${randomBytes(6).toString('hex')}`;
    const admin = postgres(adminUrl, { max: 1, onnotice: false });
    await admin.unsafe(
      `create database "${name}" template "${process.env.RETAINER_BROWSER_TEMPLATE}"`,
    );
    const dbUrl = new URL(adminUrl);
    dbUrl.pathname = `/${name}`;
    const owner = createSql(dbUrl.toString()),
      runtime = createSql(dbUrl.toString(), { role: RUNTIME_ROLE }),
      control = createSql(dbUrl.toString(), { role: CONTROL_ROLE }),
      // One connection, as on Lambda, so a Better Auth hook that waits on its
      // own pool inside a transaction hangs here too.
      authControl = createSql(dbUrl.toString(), { role: CONTROL_ROLE, max: 1 });

    // The origin needs the port, so the server listens before the app exists.
    let handle: (request: Request) => Response | Promise<Response> = () =>
      new Response('starting', { status: 503 });
    const server = serve({ fetch: (request) => handle(request), port: 0, hostname: '127.0.0.1' });
    await new Promise<void>((r) => server.once('listening', () => r()));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('No listening address');
    const url = `http://localhost:${address.port}`;
    const pagesUrl = `http://127.0.0.1:${address.port}`;

    const config = loadConfig({
      DATABASE_URL: dbUrl.toString(),
      RETAINER_AUTH_SECRET: AUTH_SECRET,
      RETAINER_GOOGLE_CLIENT_ID: 'browser-test-client',
      RETAINER_GOOGLE_CLIENT_SECRET: 'browser-test-secret',
      ...(microsoft ? MICROSOFT_SETTINGS : {}),
      RETAINER_PUBLIC_ORIGIN: url,
      RETAINER_SMTP_URL: 'smtp://mail.invalid',
      RETAINER_MAIL_FROM: 'Retainer <mail@example.test>',
      LOG_LEVEL: 'error',
    });
    const authOptions = {
      config,
      hostedOnboarding,
      platformAdmin,
      sql: control,
      authSql: authControl,
      clientIp: () => '127.0.0.1',
      rateLimit: false,
      // Claude's client metadata document, without the internet.
      fetchClientMetadata: fetchClientMetadata as never,
      ...(microsoft ? { microsoftAuthority: microsoft.authority } : {}),
      google: {
        verifyIdToken: async () => true,
        getUserInfo: async (token: { idToken?: string }) => {
          const profile = JSON.parse(token.idToken ?? '{}') as Required<Profile>;
          return {
            user: {
              id: profile.sub,
              email: profile.email,
              name: profile.name,
              emailVerified: true,
            },
            data: profile,
          } as never;
        },
      },
    };
    let accountsApp = createAccountsServer(authOptions);
    let catalog: ExtensionCatalog | undefined;
    let standalone: { clientId: string; registrationId: string; redirectUri: string } | null = null;
    if (standaloneOAuth) {
      const redirectUri = 'https://workspace-app.example/callback';
      const response = await accountsApp.request(`${url}/account/auth/oauth2/register`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          client_name: 'Browser workspace app',
          redirect_uris: [redirectUri],
          token_endpoint_auth_method: 'none',
          grant_types: ['authorization_code', 'refresh_token'],
          response_types: ['code'],
          scope: 'read write offline_access',
          resources: [`${url}/v1`],
        }),
      });
      if (response.status !== 201)
        throw new Error(`fixture client failed: ${await response.text()}`);
      const { client_id: clientId } = (await response.json()) as { client_id: string };
      const manifest = extensionFixture({
        name: 'browser-workspace-app',
        execution: 'standalone',
        scopes: ['read', 'write'],
        oauthClientId: clientId,
      });
      catalog = new ExtensionCatalog([{ manifest, actorCeiling: 'integration' }]);
      standalone = { clientId, registrationId: manifest.universalId, redirectUri };
      accountsApp = createAccountsServer({
        ...authOptions,
        config: {
          ...config,
          RETAINER_EXTENSION_CATALOG: JSON.stringify(
            catalog.list().map(({ digest: _digest, ...release }) => release),
          ),
        },
      });
    }
    let agentServer: ReturnType<typeof serve> | undefined;
    const anthropic =
      platformAdmin || jobsAuthoring || whatsappFixture || agentsFixture
        ? fakeAnthropic
        : undefined;
    let agentOrigin: string | undefined;
    let runTokens: RunTokens | undefined;
    const originalAnthropicOrigin = process.env.ANTHROPIC_BASE_URL;
    const originalAnthropicKey = process.env.ANTHROPIC_API_KEY;
    if (anthropic) {
      anthropic.reset();
      process.env.ANTHROPIC_BASE_URL = anthropic.url;
      process.env.ANTHROPIC_API_KEY = 'test-key';
      const agent = createAgentApp({
        apiOrigin: url,
        runtimeSecret: RUNTIME_SECRET,
        mastraUrl: dbUrl.toString(),
        pollIntervalMs: 500,
      });
      agentServer = serve({ fetch: agent.fetch, port: 0, hostname: '127.0.0.1' });
      await new Promise<void>((resolve) => agentServer?.once('listening', resolve));
      const address = agentServer.address();
      if (!address || typeof address === 'string') throw new Error('No agent runtime address');
      agentOrigin = `http://127.0.0.1:${address.port}`;
      const { privateKey, publicKey } = await generateKeyPair('EdDSA');
      runTokens = new RunTokens({
        issuer: url,
        keyId: 'platform-browser',
        signingKey: privateKey,
        verificationKey: publicKey,
      });
    }
    const jobCatalog = (catalog ?? new ExtensionCatalog()).runtime;
    const jobs = jobsAuthoring
      ? new Jobs(runtime, {
          catalog: jobCatalog,
          approvalSecret: AUTH_SECRET,
          publicOrigin: url,
        })
      : undefined;
    const phone = {
      voice: {
        origin: 'https://voice.example.test',
        secret: 'fake-test-voice-secret',
        model: { provider: 'fake', model: 'browser' },
      },
      twilio: { accountSid: `AC${'a'.repeat(32)}`, authToken: 'fake-test-twilio-token' },
    };
    const liveVoice = new VoiceAgents(runtime, { ...phone, accounts: true, catalog: jobCatalog });
    const goLive =
      jobs &&
      new GoLive(runtime, jobs, liveVoice, new FeatureBuilds(runtime, true, url, liveVoice));
    async function call(workspaceId: string, from: string, to: string) {
      if (!phoneFixture || !jobs) throw new Error('Synthetic calls require the phone fixture');
      const agents = new VoiceAgents(runtime, { ...phone, accounts: true, catalog: jobCatalog });
      const calls = new CustomerConversations(agents);
      const open = await calls.admitPhone({
        from,
        to,
        key: 'fixture',
        callSid: `CA${randomUUID().replaceAll('-', '')}`,
      });
      if (!open || !('admission' in open) || !open.admission)
        throw new Error('The fixture line did not answer');
      const claim = await calls.claim(open.id, open.admission, phone.voice.secret);
      const ended = await calls.finish(open.id, claim.token, {
        outcome: 'answered',
        summary: 'Synthetic booking inquiry.',
        transcript: [],
      });
      await jobs.sources.process(workspaceId);
      await jobs.sources.process(workspaceId);
      return { id: open.id, outcome: ended.outcome };
    }
    const pools: ReturnType<typeof createSql>[] = [];
    const agentWorld = agentsFixture
      ? await phoneWorld({
          name,
          url: dbUrl.toString(),
          owner,
          connect: (options) => {
            const pool = createSql(dbUrl.toString(), options);
            pools.push(pool);
            return pool;
          },
          connectUrl: () => {
            throw new Error('Not in the browser fixture');
          },
          drop: async () => {},
        })
      : undefined;
    let lastCode: string | undefined;
    const api = createApp({
      sql: runtime,
      publicOrigin: url,
      ...(pagesFixture ? { pagesOrigin: pagesUrl } : {}),
      accountsSecret: AUTH_SECRET,
      ...(jobs
        ? {
            jobs: createJobsApi(runtime, jobs, {
              catalog: jobCatalog,
              model: false,
              agent: true,
              inboundCalls: phoneFixture,
            }),
          }
        : {}),
      platformAdmin,
      ...(agentWorld && {
        agents: {
          service: agentWorld.agents,
          whatsapp: agentWorld.whatsapp,
          calls: agentWorld.calls,
          runtime: () => agentWorld.runtime,
        },
      }),
      ...(phoneFixture && { voiceAgents: phone }),
      ...(agentOrigin && {
        agent: {
          runtimeSecret: RUNTIME_SECRET,
          upstream: agentOrigin,
          readStoreUrl: dbUrl.toString(),
        },
      }),
      ...(runTokens && { runTokens }),
      ...(whatsappFixture && {
        agentWhatsApp: {
          driver: { deliver: async () => {}, deliverCustomer: async () => {} },
          provider: {
            appSecret: 'synthetic-whatsapp-secret',
            verifyToken: 'synthetic-verify',
            digestKey: 'synthetic-whatsapp-code-digest',
            origin: url,
            phoneNumberId: '123456',
            businessNumber: '12125550199',
            template: 'retainer_connect',
            language: 'en_US',
            post: async (body: unknown) => {
              const message = body as {
                template?: { components?: { parameters?: { text: string }[] }[] };
              };
              lastCode = message.template?.components?.[0]?.parameters?.[0]?.text;
              return { status: 200, body: JSON.stringify({ messages: [{ id: randomUUID() }] }) };
            },
          },
        },
      }),
      ...(catalog ? { extensionCatalog: catalog } : {}),
      webDir: fileURLToPath(new URL('../../web/dist', import.meta.url)),
    });
    const serveApp = (request: Request) => {
      const path = new URL(request.url).pathname;
      return path === '/account' ||
        path.startsWith('/account/') ||
        path.startsWith('/.well-known/oauth-authorization-server')
        ? accountsApp.fetch(request)
        : api.fetch(request);
    };
    handle = pagesFixture
      ? withPagesHost(serveApp, { origin: pagesUrl, sql: runtime, appOrigin: url })
      : serveApp;

    async function signIn(context: BrowserContext, profile: Profile) {
      await selectInitialView(context, initialView);
      const response = await context.request.post(`${url}/account/auth/sign-in/social`, {
        headers: { origin: url },
        data: {
          provider: 'google',
          idToken: { token: JSON.stringify({ sub: profile.sub ?? randomUUID(), ...profile }) },
        },
      });
      if (!response.ok()) throw new Error(`sign-in failed: ${await response.text()}`);
    }

    async function checkJobDrafts(workspaceId: string) {
      if (!jobs) throw new Error('Jobs require the authoring fixture');
      for (
        let candidate = await jobs.claimValidation(workspaceId);
        candidate;
        candidate = await jobs.claimValidation(workspaceId)
      ) {
        const sdk = await jobSdkDescription(runtime, workspaceId, candidate, jobCatalog, {
          model: false,
          agent: true,
        });
        const result = await checkJobPlan(candidate.source, sdk, AbortSignal.timeout(10_000));
        if (!result.artifact) throw new Error(JSON.stringify(result.problems));
        await jobs.recordValidation(
          workspaceId,
          candidate.plan_id,
          candidate.id,
          {
            status: 'valid',
            sourceDigest: result.artifact.sourceDigest,
            sdkVersion: String(result.artifact.sdkVersion),
            artifact: result.artifact,
          },
          candidate.validation.attempt,
        );
      }
      // A trusted agent's setup goes live by itself once it is checked.
      while (await goLive?.advance(workspaceId));
    }

    function runJobPreview(workspaceId: string) {
      return processJobPreview(runtime, workspaceId, async ({ version, preview }) => {
        if (version.validation.status !== 'valid') throw new Error('Expected a validated plan');
        return {
          evidence: await previewJobPlan(
            version.validation.artifact,
            preview,
            AbortSignal.timeout(10_000),
          ),
        };
      });
    }

    try {
      await use({
        url,
        pagesUrl,
        owner,
        signIn,
        microsoft,
        standalone,
        lastWhatsAppCode: () => lastCode,
        checkJobDrafts,
        runJobPreview,
        call,
        ...(agentWorld ? { agentWorld } : {}),
        ...(anthropic ? { anthropic } : {}),
      });
    } finally {
      await new Promise<void>((resolve, reject) => {
        server.close((e) => (e ? reject(e) : resolve()));
        if ('closeAllConnections' in server) server.closeAllConnections();
      });
      await Promise.all(pools.map((pool) => pool.end()));
      await Promise.all([runtime.end(), control.end(), authControl.end(), owner.end()]);
      if (agentServer) {
        const runtimeServer = agentServer;
        await new Promise<void>((resolve) => {
          runtimeServer.close(() => resolve());
          if ('closeAllConnections' in runtimeServer) runtimeServer.closeAllConnections();
        });
      }
      if (anthropic) {
        if (originalAnthropicOrigin === undefined) delete process.env.ANTHROPIC_BASE_URL;
        else process.env.ANTHROPIC_BASE_URL = originalAnthropicOrigin;
        if (originalAnthropicKey === undefined) delete process.env.ANTHROPIC_API_KEY;
        else process.env.ANTHROPIC_API_KEY = originalAnthropicKey;
      }
      await microsoft?.close();
      await admin.unsafe(`drop database "${name}" with (force)`);
      await admin.end();
    }
  },
});
export { expect };
