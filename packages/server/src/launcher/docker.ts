import { randomUUID } from 'node:crypto';
import { request } from 'node:http';
import type { Duplex } from 'node:stream';
import {
  decodeInvocation,
  decodeVerification,
  type ExecutionResult,
  executionResultSchema,
  type Invocation,
  type VerificationInvocation,
  type VerificationResult,
  verificationResultSchema,
} from '@retainer/extension';
import {
  JOB_CHECK_OUTPUT_BYTES,
  JOB_CHECK_SECONDS,
  JOB_RUNNER_FUNCTION_ID,
  JOB_RUNTIME_LIMITS,
  type JobCheckInvocation,
  type JobInvocation,
  jobCheckExecutionResultSchema,
  jobCheckInvocationSchema,
  jobInvocationSchema,
  ROUTINE_RUNNER_FUNCTION_ID,
  type RoutineInvocation,
  routineInvocationSchema,
} from '@retainer/shared';
import { z } from 'zod';

export const bundleSchema = z.strictObject({
  id: z.string().regex(/^[a-zA-Z0-9_-]{1,100}$/),
  image: z.string().regex(/^(?:sha256:|[a-zA-Z0-9._:/-]+@sha256:)[a-f0-9]{64}$/),
  releaseDigest: z.string().regex(/^[a-f0-9]{64}$/),
  functionIds: z.array(z.uuid()).max(100),
  verifierFunctionIds: z.array(z.uuid()).max(100).default([]),
});
export type Bundle = z.infer<typeof bundleSchema>;

/** Only the trusted launcher can reach this Unix socket. No execution receives it. */
class DockerEngine {
  constructor(
    private readonly socketPath: string,
    private readonly version = 'v1.47',
  ) {}
  call(
    method: string,
    path: string,
    body?: unknown,
    timeoutMs = 10000,
  ): Promise<{ status: number; body: Buffer }> {
    return new Promise((resolve, reject) => {
      const bytes = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
      const req = request(
        {
          socketPath: this.socketPath,
          path: `/${this.version}${path}`,
          method,
          headers: bytes
            ? { 'content-type': 'application/json', 'content-length': bytes.length }
            : {},
        },
        (res) => {
          const chunks: Buffer[] = [];
          let length = 0;
          res.on('data', (chunk: Buffer) => {
            length += chunk.length;
            if (length > 2 * 1024 * 1024) {
              res.destroy();
              reject(new Error('Docker response exceeds limit'));
            } else chunks.push(chunk);
          });
          res.on('end', () =>
            resolve({ status: res.statusCode ?? 500, body: Buffer.concat(chunks) }),
          );
          res.on('error', () => reject(new Error('Docker response failed')));
        },
      );
      req.setTimeout(timeoutMs, () => req.destroy());
      req.on('error', () => reject(new Error('Docker request failed')));
      req.end(bytes);
    });
  }
  async json<T>(method: string, path: string, body?: unknown, timeoutMs?: number): Promise<T> {
    const result = await this.call(method, path, body, timeoutMs);
    if (result.status < 200 || result.status >= 300) throw new Error('Docker operation failed');
    try {
      return JSON.parse(result.body.toString()) as T;
    } catch {
      throw new Error('invalid Docker response');
    }
  }
  attach(id: string, outputLimit = 65536): Promise<{ socket: Duplex; output: Promise<Buffer> }> {
    return new Promise((resolve, reject) => {
      const req = request({
        socketPath: this.socketPath,
        path: `/${this.version}/containers/${id}/attach?stream=1&stdin=1&stdout=1&stderr=1`,
        method: 'POST',
        headers: { connection: 'Upgrade', upgrade: 'tcp' },
      });
      req.setTimeout(10000, () => req.destroy());
      req.on('error', () => reject(new Error('Docker attachment failed')));
      req.on('response', (res) => {
        res.resume();
        reject(new Error('Docker did not upgrade attachment'));
      });
      req.on('upgrade', (_res, socket, head) => {
        socket.setTimeout(0);
        let buffered = Buffer.alloc(0),
          outBytes = 0,
          errBytes = 0;
        const stdout: Buffer[] = [];
        const output = new Promise<Buffer>((complete, fail) => {
          const consume = (chunk: Buffer) => {
            buffered = Buffer.concat([buffered, chunk]);
            while (buffered.length >= 8) {
              const stream = buffered[0],
                length = buffered.readUInt32BE(4);
              if (length > (stream === 1 ? outputLimit : 65536)) {
                socket.destroy();
                fail(new Error('execution frame exceeds limit'));
                return;
              }
              if (buffered.length < 8 + length) return;
              const bytes = buffered.subarray(8, 8 + length);
              buffered = buffered.subarray(8 + length);
              if (stream === 1) {
                outBytes += bytes.length;
                stdout.push(bytes);
              } else if (stream === 2) errBytes += bytes.length;
              else {
                socket.destroy();
                fail(new Error('invalid execution frame'));
                return;
              }
              if (outBytes > outputLimit || errBytes > 65536) {
                socket.destroy();
                fail(new Error('execution output exceeds limit'));
                return;
              }
            }
          };
          socket.on('data', consume);
          socket.on('end', () =>
            buffered.length
              ? fail(new Error('incomplete execution frame'))
              : complete(Buffer.concat(stdout)),
          );
          socket.on('error', () => fail(new Error('execution stream failed')));
          if (head.length) consume(head);
        });
        resolve({ socket, output });
      });
      req.end();
    });
  }
}

/** The deployment credential each first-party bundle receives, by env name. */
const BUNDLE_CREDENTIALS: Readonly<
  Record<string, 'EXA_API_KEY' | 'TREG_TOKEN' | 'RESEND_INBOX_API_KEY'>
> = {
  enrichment: 'EXA_API_KEY',
  treg: 'TREG_TOKEN',
  'resend-inbox': 'RESEND_INBOX_API_KEY',
};

function bundleCredential(
  bundleId: string,
  credentials: Partial<Record<string, string>> | undefined,
): string[] {
  const name = Object.hasOwn(BUNDLE_CREDENTIALS, bundleId)
    ? BUNDLE_CREDENTIALS[bundleId]
    : undefined;
  const value = name ? credentials?.[name] : undefined;
  return name && value ? [`${name}=${value}`] : [];
}

export class DockerSandbox {
  private readonly engine: DockerEngine;
  private readonly bundles = new Map<string, Bundle>();
  private readonly active = new Set<string>();
  /** Verifiers have their own pool, so busy runs cannot starve webhook ingress. */
  private readonly slots = { run: 0, verify: 0 };
  private readonly capacity: { run: number; verify: number };
  private readonly healthTtlMs: number;
  private healthy: { at: number; check: Promise<unknown> } | undefined;
  private stopped = false;
  constructor(
    private readonly options: {
      socketPath: string;
      networkPrefix: string;
      apiContainer: string;
      proxyContainer: string;
      proxyOrigin: string;
      apiOrigin: string;
      /** Deployment credentials by env name; each reaches only its bundle (BUNDLE_CREDENTIALS). */
      credentials?: Partial<Record<(typeof BUNDLE_CREDENTIALS)[string], string>>;
      bundles: readonly z.input<typeof bundleSchema>[];
      /** Concurrent launches per kind; defaults to 32 runs and 8 verifiers. */
      capacity?: { run?: number; verify?: number };
      /** How long a passing health check is reused before launching; defaults to 30 seconds. */
      healthTtlMs?: number;
    },
  ) {
    this.capacity = { run: options.capacity?.run ?? 32, verify: options.capacity?.verify ?? 8 };
    for (const value of Object.values(this.capacity))
      if (!Number.isInteger(value) || value < 1 || value > 256)
        throw new Error('launcher capacity must be 1–256');
    this.healthTtlMs = options.healthTtlMs ?? 30000;
    if (
      !/^[a-zA-Z0-9_.-]{1,100}$/.test(options.networkPrefix) ||
      ['host', 'bridge', 'none'].includes(options.networkPrefix)
    )
      throw new Error('execution needs a dedicated network prefix');
    if (
      !/^[a-zA-Z0-9_.-]{1,128}$/.test(options.proxyContainer) ||
      (options.apiContainer && !/^[a-zA-Z0-9_.-]{1,128}$/.test(options.apiContainer)) ||
      options.apiContainer === options.proxyContainer
    )
      throw new Error('launcher needs distinct fixed API and proxy containers');
    const proxy = new URL(options.proxyOrigin),
      api = new URL(options.apiOrigin);
    if (!options.apiContainer && api.protocol !== 'https:')
      throw new Error('a remote execution API requires HTTPS through the trusted proxy');
    if (
      proxy.protocol !== 'http:' ||
      proxy.username ||
      proxy.password ||
      proxy.pathname !== '/' ||
      proxy.search ||
      proxy.hash
    )
      throw new Error('invalid egress proxy origin');
    if (
      !['http:', 'https:'].includes(api.protocol) ||
      api.username ||
      api.password ||
      api.pathname !== '/' ||
      api.search ||
      api.hash
    )
      throw new Error('invalid execution API origin');
    this.engine = new DockerEngine(options.socketPath);
    for (const input of options.bundles) {
      const bundle = bundleSchema.parse(input);
      if (this.bundles.has(bundle.id)) throw new Error('duplicate bundle');
      if (!options.apiContainer && bundle.functionIds.includes(ROUTINE_RUNNER_FUNCTION_ID))
        throw new Error('the routine runner requires a local API container');
      if (!options.apiContainer && bundle.functionIds.includes(JOB_RUNNER_FUNCTION_ID))
        throw new Error('the job runner requires a local API container');
      const ids = [...bundle.functionIds, ...bundle.verifierFunctionIds];
      if (!ids.length || new Set(ids).size !== ids.length)
        throw new Error('duplicate or empty bundle functions');
      this.bundles.set(bundle.id, structuredClone(bundle));
    }
  }
  async health() {
    const engine = await this.engine.json<{ Version: string }>('GET', '/version');
    const major = Number(engine.Version?.split('.')[0]);
    if (!Number.isInteger(major) || major < 28)
      throw new Error('Docker 28 or later is required for isolated gateway networks');
    for (const container of [this.options.apiContainer, this.options.proxyContainer]) {
      if (!container) continue; // A remote HTTPS API is reached only through the trusted proxy.
      const info = await this.engine.json<{ State: { Running: boolean } }>(
        'GET',
        `/containers/${encodeURIComponent(container)}/json`,
      );
      if (!info.State.Running) throw new Error('trusted API/proxy container is not running');
    }
    for (const bundle of this.bundles.values()) await this.checkImage(bundle);
    return {
      status: 'ok',
      protocolVersion: 1,
      runtimeVersion: 'node24',
      bundles: this.bundles.size,
    };
  }
  /** Shares one recent passing health check across launches; a failure is never reused. */
  private async ready() {
    const cached = this.healthy;
    if (cached && Date.now() - cached.at < this.healthTtlMs) return cached.check;
    const entry = { at: Date.now(), check: this.health() };
    this.healthy = entry;
    try {
      return await entry.check;
    } catch (error) {
      if (this.healthy === entry) this.healthy = undefined;
      throw error;
    }
  }
  private async checkImage(bundle: Bundle) {
    const image = await this.engine.json<{
      Config: { Labels?: Record<string, string>; Env?: string[] };
    }>('GET', `/images/${encodeURIComponent(bundle.image)}/json`);
    const labels = image.Config.Labels ?? {};
    if (
      labels['retainer.extension.protocol'] !== '1' ||
      labels['retainer.extension.runtime'] !== 'node24' ||
      labels['retainer.extension.release'] !== bundle.releaseDigest ||
      labels['retainer.extension.bundle'] !== bundle.id
    )
      throw new Error('runner image does not match registered release/protocol');
    if (
      image.Config.Env?.some((entry) => {
        const name = (entry.split('=')[0] ?? '').toUpperCase();
        return (
          /(TOKEN|SECRET|PASSWORD|DATABASE|AWS_ACCESS_KEY)/.test(name) ||
          Object.values<string>(BUNDLE_CREDENTIALS).includes(name)
        );
      })
    )
      throw new Error('runner image contains forbidden credential environment');
  }
  async run(
    bundleId: string,
    input: Invocation | RoutineInvocation | JobInvocation | JobCheckInvocation,
    signal: AbortSignal,
  ): Promise<ExecutionResult> {
    // A routine run is closed (routines spec §3.3): its network reaches the
    // API and nothing else, with no egress proxy.
    const kind = (input as { kind?: unknown }).kind;
    const invocation =
      kind === 'job_check'
        ? jobCheckInvocationSchema.parse(input)
        : kind === 'job_plan'
          ? jobInvocationSchema.parse(input)
          : kind === 'routine'
            ? routineInvocationSchema.parse(input)
            : decodeInvocation(JSON.stringify(input));
    const origin = new URL(invocation.apiOrigin);
    if (
      origin.origin !== new URL(this.options.apiOrigin).origin ||
      origin.username ||
      origin.password ||
      origin.pathname !== '/' ||
      origin.search ||
      origin.hash
    )
      throw new Error('execution API origin differs from configuration');
    const result = await this.launch(bundleId, invocation, signal, false);
    return kind === 'job_check'
      ? jobCheckExecutionResultSchema.parse(result)
      : executionResultSchema.parse(result);
  }
  async verify(
    bundleId: string,
    input: VerificationInvocation,
    signal: AbortSignal,
  ): Promise<VerificationResult> {
    return verificationResultSchema.parse(
      await this.launch(bundleId, decodeVerification(JSON.stringify(input)), signal, true),
    );
  }
  private async launch(
    bundleId: string,
    invocation:
      | Invocation
      | VerificationInvocation
      | RoutineInvocation
      | JobInvocation
      | JobCheckInvocation,
    signal: AbortSignal,
    verifying: boolean,
  ) {
    const bundle = this.bundles.get(bundleId);
    const jobPlan = 'kind' in invocation && invocation.kind === 'job_plan';
    const jobCheck = 'kind' in invocation && invocation.kind === 'job_check';
    const disconnected = verifying || jobCheck;
    const closed = jobPlan || jobCheck || ('kind' in invocation && invocation.kind === 'routine');
    const functionId =
      'functionId' in invocation
        ? invocation.functionId
        : jobPlan || jobCheck
          ? JOB_RUNNER_FUNCTION_ID
          : ROUTINE_RUNNER_FUNCTION_ID;
    if (
      !bundle ||
      bundle.releaseDigest !== invocation.releaseDigest ||
      !(verifying ? bundle.verifierFunctionIds : bundle.functionIds).includes(functionId)
    )
      throw new Error('unknown execution bundle');
    const deadline = new Date(invocation.deadline).getTime();
    const remaining = deadline - Date.now();
    const maxDuration = jobCheck
      ? JOB_CHECK_SECONDS * 1000
      : jobPlan
        ? JOB_RUNTIME_LIMITS.maxRunSeconds * 1000
        : verifying
          ? 5000
          : 300000;
    if (signal.aborted || remaining <= 0 || remaining > maxDuration)
      throw new Error('invalid execution deadline');
    const pool = verifying ? 'verify' : 'run';
    if (this.stopped || this.slots[pool] >= this.capacity[pool])
      throw new Error('launcher capacity unavailable');
    this.slots[pool]++;
    try {
      await this.ready();
    } catch (error) {
      this.slots[pool]--;
      throw error;
    }
    const nonce = randomUUID(),
      name = `retainer-run-${nonce}`,
      networkName = `${this.options.networkPrefix}-${nonce}`;
    let network = disconnected ? '' : networkName;
    let container = name,
      attachment: Duplex | undefined;
    const stop = () => {
      void this.engine.call('DELETE', `/containers/${container}?force=1`).catch(() => {});
    };
    const timer = setTimeout(stop, Math.max(0, deadline - Date.now()));
    signal.addEventListener('abort', stop, { once: true });
    this.active.add(name);
    try {
      if (!disconnected) {
        const createdNetwork = await this.engine.json<{ Id: string }>('POST', '/networks/create', {
          Name: networkName,
          Driver: 'bridge',
          Internal: true,
          EnableIPv6: false,
          Options: { 'com.docker.network.bridge.gateway_mode_ipv4': 'isolated' },
          Labels: {
            'retainer.extension.run': '1',
            'retainer.extension.launcher': this.options.networkPrefix,
            'retainer.extension.expires': String(deadline),
          },
        });
        if (!/^[a-f0-9]{64}$/.test(createdNetwork.Id))
          throw new Error('invalid execution network ID');
        network = createdNetwork.Id;
        const inspected = await this.engine.json<{
          Internal: boolean;
          EnableIPv6: boolean;
          Options: Record<string, string>;
        }>('GET', `/networks/${network}`);
        if (
          !inspected.Internal ||
          inspected.EnableIPv6 ||
          inspected.Options['com.docker.network.bridge.gateway_mode_ipv4'] !== 'isolated'
        )
          throw new Error('execution network isolation is unavailable');
        for (const [container, origin] of [
          [this.options.apiContainer, this.options.apiOrigin],
          ...(closed ? [] : [[this.options.proxyContainer, this.options.proxyOrigin]]),
        ]) {
          if (!container) continue;
          if (!origin) throw new Error('missing trusted endpoint');
          const connected = await this.engine.call('POST', `/networks/${network}/connect`, {
            Container: container,
            EndpointConfig: { Aliases: [new URL(origin).hostname] },
          });
          if (connected.status !== 200)
            throw new Error('failed to connect trusted execution endpoint');
        }
      }
      if (signal.aborted || Date.now() >= deadline)
        throw new Error('execution expired before launch');
      const created = await this.engine.json<{ Id: string }>(
        'POST',
        `/containers/create?name=${name}`,
        {
          Image: bundle.image,
          User: '65532:65532',
          AttachStdin: true,
          AttachStdout: true,
          AttachStderr: true,
          OpenStdin: true,
          StdinOnce: true,
          Tty: false,
          Env:
            verifying || closed
              ? []
              : [
                  `HTTP_PROXY=${this.options.proxyOrigin}`,
                  `HTTPS_PROXY=${this.options.proxyOrigin}`,
                  'NO_PROXY=',
                  'NODE_USE_ENV_PROXY=1',
                  ...bundleCredential(bundle.id, this.options.credentials),
                ],
          Labels: {
            'retainer.extension.run': '1',
            'retainer.extension.launcher': this.options.networkPrefix,
            'retainer.extension.expires': String(deadline),
          },
          HostConfig: {
            NetworkMode: disconnected ? 'none' : network,
            ReadonlyRootfs: true,
            CapDrop: ['ALL'],
            SecurityOpt: ['no-new-privileges'],
            PidsLimit: 64,
            Memory: 268435456,
            NanoCpus: 1000000000,
            Tmpfs: { '/tmp': 'rw,noexec,nosuid,size=16777216' },
            LogConfig: { Type: 'none', Config: {} },
            Privileged: false,
          },
        },
      );
      if (!/^[a-f0-9]{64}$/.test(created.Id)) throw new Error('invalid created container ID');
      container = created.Id;
      if (signal.aborted) throw new Error('execution aborted');
      const stream = await this.engine.attach(
        container,
        jobCheck ? JOB_CHECK_OUTPUT_BYTES : undefined,
      );
      attachment = stream.socket;
      // Attach before start, so stdin cannot be lost and stdout cannot race collection.
      const started = await this.engine.call('POST', `/containers/${container}/start`);
      if (started.status !== 204) throw new Error('runner failed to start');
      stream.socket.end(JSON.stringify(invocation));
      const [output, exit] = await Promise.all([
        stream.output,
        this.engine.json<{ StatusCode: number }>(
          'POST',
          `/containers/${container}/wait?condition=not-running`,
          undefined,
          remaining + 5000,
        ),
      ]);
      if (exit.StatusCode !== 0) throw new Error('runner failed');
      try {
        return JSON.parse(output.toString()) as unknown;
      } catch {
        throw new Error('invalid runner result');
      }
    } finally {
      clearTimeout(timer);
      signal.removeEventListener('abort', stop);
      attachment?.destroy();
      await this.engine.call('DELETE', `/containers/${container}?force=1`).catch(() => {});
      if (network) await this.removeNetwork(network);
      this.active.delete(name);
      this.slots[pool]--;
    }
  }
  private async removeNetwork(network: string) {
    for (const container of [this.options.apiContainer, this.options.proxyContainer])
      await this.engine
        .call('POST', `/networks/${network}/disconnect`, { Container: container, Force: true })
        .catch(() => {});
    await this.engine.call('DELETE', `/networks/${network}`).catch(() => {});
  }

  async collectExpired() {
    const filters = encodeURIComponent(
      JSON.stringify({
        label: [
          'retainer.extension.run=1',
          `retainer.extension.launcher=${this.options.networkPrefix}`,
        ],
      }),
    );
    const rows = await this.engine.json<{ Id: string; Labels: Record<string, string> }[]>(
      'GET',
      `/containers/json?all=1&filters=${filters}`,
    );
    for (const row of rows) {
      const expires = Number(row.Labels['retainer.extension.expires']);
      if (Number.isFinite(expires) && expires <= Date.now() && /^[a-f0-9]{64}$/.test(row.Id))
        await this.engine.call('DELETE', `/containers/${row.Id}?force=1`);
    }
    const networks = await this.engine.json<{ Id: string; Labels: Record<string, string> }[]>(
      'GET',
      `/networks?filters=${filters}`,
    );
    for (const network of networks) {
      const expires = Number(network.Labels['retainer.extension.expires']);
      if (Number.isFinite(expires) && expires <= Date.now() && /^[a-f0-9]{64}$/.test(network.Id))
        await this.removeNetwork(network.Id);
    }
  }
  async stop() {
    this.stopped = true;
    await Promise.all(
      [...this.active].map((name) =>
        this.engine.call('DELETE', `/containers/${name}?force=1`).catch(() => {}),
      ),
    );
  }
}
