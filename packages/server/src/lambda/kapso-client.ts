import { z } from 'zod';
import { KAPSO_REQUEST_TIMEOUT_MS, Kapso, type KapsoProvider } from '../sources/kapso.js';
import { invokeLambda, type LambdaInvoke } from '../worker/lambda-driver.js';

const response = z.strictObject({
  status: z.union([z.literal(0), z.number().int().min(200).max(599)]),
  payload: z.json(),
});

/** The API and extension control reach the provider via the private Lambda endpoint. */
export function hostedKapso(
  functionName: string | undefined,
  invoke: LambdaInvoke = invokeLambda,
): KapsoProvider {
  if (!functionName) return () => undefined;
  const client = new Kapso(async (request) => {
    const deadlineAt = Date.now() + KAPSO_REQUEST_TIMEOUT_MS;
    const payload = Buffer.from(JSON.stringify({ protocolVersion: 1, ...request, deadlineAt }));
    const remaining = deadlineAt - Date.now();
    if (remaining <= 0) return { status: 0, payload: null };
    // The shared invoke transport has one attempt. A lost result might be an
    // accepted send, so never retry it at the transport layer.
    const result = await invoke(functionName, payload, AbortSignal.timeout(remaining));
    if (result.StatusCode !== 200 || result.FunctionError || !result.Payload)
      return { status: 0, payload: null };
    return response.parse(JSON.parse(Buffer.from(result.Payload).toString('utf8')));
  });
  return () => client;
}
