import { createServer } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import {
  JOB_RUNNER_FUNCTION_ID,
  JOB_RUNNER_REGISTRATION_ID,
  JOB_SDK_VERSION,
} from '@retainer/shared';
import { expect, it } from 'vitest';
import { LauncherDriver } from './launch-driver.js';

it('waits for the launcher to send the job result and obeys the execution signal', async () => {
  const token = 'a'.repeat(32);
  const digest = 'a'.repeat(64);
  const runId = 'a3b22be0-4f1c-4f86-aa56-86489e629012';
  const executable = {
    registrationId: JOB_RUNNER_REGISTRATION_ID,
    functionId: JOB_RUNNER_FUNCTION_ID,
    releaseDigest: digest,
    packageDigest: digest,
    handlerDigest: digest,
    runtimeVersion: 'node24' as const,
    driverTarget: 'job-runner',
  };
  const invocation = {
    kind: 'job_plan' as const,
    protocolVersion: 1 as const,
    releaseDigest: digest,
    jobId: 'ddb0203e-a43f-479d-abdf-b1a935f4180c',
    runId,
    attempt: 1,
    deadline: new Date(Date.now() + 600_000).toISOString(),
    apiOrigin: 'https://retainer.invalid',
    runToken: 'job-run-token',
    artifact: {
      sdkVersion: JOB_SDK_VERSION,
      sourceDigest: digest,
      sdkDigest: digest,
      compiledDigest: digest,
      javascript: 'export function main() {}',
    },
  };
  let markReceived!: () => void;
  const received = new Promise<void>((resolve) => {
    markReceived = resolve;
  });
  const controller = new AbortController();
  const result = { status: 'succeeded', output: { handled: true } };
  let requests = 0;
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    if (
      req.url !== '/run' ||
      req.method !== 'POST' ||
      req.headers.authorization !== `Bearer ${token}` ||
      JSON.parse(Buffer.concat(chunks).toString()).invocation.runId !== runId
    ) {
      res.writeHead(400).end();
      return;
    }
    if (++requests === 2) markReceived();
    await delay(20);
    res.end(JSON.stringify(result));
  });
  try {
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as { port: number }).port;
    const driver = new LauncherDriver(`http://127.0.0.1:${port}`, token);
    expect(await driver.invoke(executable, invocation, AbortSignal.timeout(2_000))).toEqual(result);
    const interrupted = driver.invoke(executable, invocation, controller.signal);
    await received;
    controller.abort();
    await expect(interrupted).rejects.toMatchObject({ name: 'AbortError' });
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
