import { RECALL_REGIONS, type RecallRegion } from '@retainer/shared';
import { z } from 'zod';
import {
  RecallClient,
  type RecallUploadAccess,
  recallAllocationSchema,
  recallUploadSchema,
} from '../recordings/recall.js';
import { invokeLambda, type LambdaInvoke } from '../worker/lambda-driver.js';

const requestSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('create'), recordingId: z.uuid() }),
  z.strictObject({ kind: z.literal('retrieve'), uploadId: z.uuid() }),
]);
const retrievedUploadSchema = recallUploadSchema.nullable();

/** IAM-only egress for the isolated API. The caller cannot choose a host or access media. */
export function createRecallUploadHandler(recall: RecallUploadAccess) {
  return async (event: unknown) => {
    const request = requestSchema.parse(event);
    try {
      return request.kind === 'create'
        ? await recall.create(request.recordingId)
        : await recall.upload(request.uploadId);
    } catch {
      throw new Error('Recall upload request failed');
    }
  };
}

export async function handler(event: unknown) {
  const region = z.enum(RECALL_REGIONS).safeParse(process.env.RETAINER_RECALL_REGION);
  const key = process.env.RETAINER_RECALL_API_KEY;
  if (!region.success || !key) throw new Error('Recall upload is not configured');
  return createRecallUploadHandler(new RecallClient(region.data, key))(event);
}

export function hostedRecallUpload(
  functionName: string | undefined,
  region: RecallRegion | undefined,
  invoke: LambdaInvoke = invokeLambda,
): RecallUploadAccess | undefined {
  if (!functionName || !region) return undefined;
  const target = functionName;

  async function call(request: z.infer<typeof requestSchema>, signal?: AbortSignal) {
    const timeout = AbortSignal.timeout(12_000);
    const result = await invoke(
      target,
      Buffer.from(JSON.stringify(request)),
      signal ? AbortSignal.any([timeout, signal]) : timeout,
    );
    if (result.StatusCode !== 200 || result.FunctionError || !result.Payload)
      throw new Error('Recall upload function failed');
    return JSON.parse(Buffer.from(result.Payload).toString('utf8')) as unknown;
  }

  return {
    region,
    create: async (recordingId) =>
      recallAllocationSchema.parse(await call({ kind: 'create', recordingId })),
    upload: async (uploadId, signal) => {
      const upload = retrievedUploadSchema.parse(
        await call({ kind: 'retrieve', uploadId }, signal),
      );
      if (upload && upload.id !== uploadId) throw new Error('Recall returned a different upload');
      return upload;
    },
  };
}
