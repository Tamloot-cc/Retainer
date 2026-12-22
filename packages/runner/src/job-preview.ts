import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  type JobPreviewEvidence,
  type JobPreviewSample,
  type JobRunnerArtifact,
  jobEffectRequestSchema,
  jobReportSchema,
} from '@retainer/shared';
import { runJobSandbox } from './job.js';

/** The sandbox receives sample data and only this local responder. */
export async function previewJobPlan(
  artifact: JobRunnerArtifact,
  sample: JobPreviewSample,
  signal: AbortSignal,
): Promise<JobPreviewEvidence> {
  const stop = new AbortController();
  const operations: JobPreviewEvidence['operations'] = [];
  const budget = 100;
  function requireLive(operation: string): never {
    if (operations.length < budget)
      operations.push({ operation, disposition: 'requires_live_result' });
    stop.abort();
    throw new Error('this operation needs a live result');
  }
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'retainer-job-preview-')));
  try {
    const result = await runJobSandbox(
      directory,
      artifact.javascript,
      {
        async request(_method, path, body) {
          if (path === 'validate-ending')
            return { ending: (body as { ending: unknown }).ending, proof: 'preview' };
          if (path !== 'read') return requireLive('runtime');
          const { operation, args } = body as {
            operation: string;
            args: { id?: string; object?: string; ids?: string[] };
          };
          if (operations.length >= budget) return requireLive(operation);
          if (operation === 'history') {
            operations.push({ operation, disposition: 'sample_read' });
            return { result: { items: [], nextCursor: null } };
          }
          if (operation === 'members' && args.ids) {
            const members = args.ids.map((id) => sample.members?.find((entry) => entry.id === id));
            if (members.every((member) => member)) {
              operations.push({ operation, disposition: 'sample_read' });
              return { result: members };
            }
          }
          const record = sample.record;
          if (
            operation === 'records.get' &&
            record &&
            args.id === record.id &&
            args.object === record.object
          ) {
            operations.push({ operation, disposition: 'sample_read' });
            return { result: record.value };
          }
          return requireLive(operation);
        },
        async action(path, body) {
          const parsed = jobEffectRequestSchema.safeParse(body);
          return requireLive(
            path === 'effects' && parsed.success ? parsed.data.operation : 'dispatch-retry',
          );
        },
      },
      sample.context,
      AbortSignal.any([signal, stop.signal]),
    );
    if (stop.signal.aborted)
      return { status: 'incomplete', code: 'requires_live_result', operations };
    if (result.status !== 'succeeded') return { status: 'failed', code: result.code, operations };
    const report = jobReportSchema.safeParse((result.output as { report?: unknown }).report);
    if (!report.success) return { status: 'failed', code: 'invalid_job_report', operations };
    return { status: 'complete', operations, ending: report.data.ending.kind };
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
