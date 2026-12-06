import { invokeLambda, type LambdaInvoke } from '../worker/lambda-driver.js';

const MAX_RESPONSE_BYTES = 1_000_000;
const HTTP_METADATA_SEPARATOR = Buffer.alloc(8);

/** The isolated API reaches the model through the VPC's Lambda endpoint. */
export function lambdaNotesPlanTransport(
  functionName: string,
  invoke: LambdaInvoke = invokeLambda,
): typeof fetch {
  return async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    const event = {
      version: '2.0',
      rawPath: url.pathname,
      rawQueryString: url.search.slice(1),
      requestContext: { domainName: url.hostname, http: { method: request.method } },
      headers: Object.fromEntries(request.headers),
      body: await request.text(),
      isBase64Encoded: false,
    };
    const result = await invoke(functionName, Buffer.from(JSON.stringify(event)), request.signal);
    if (
      result.StatusCode !== 200 ||
      result.FunctionError ||
      !result.Payload ||
      result.Payload.length > MAX_RESPONSE_BYTES
    )
      throw new Error('Recording notes model did not respond');

    // The model uses Lambda's streaming HTTP adapter. A synchronous Invoke
    // buffers the HTTP metadata frame and SSE body into one payload.
    const payload = Buffer.from(result.Payload);
    const boundary = payload.indexOf(HTTP_METADATA_SEPARATOR);
    if (boundary < 0 || JSON.parse(payload.toString('utf8', 0, boundary)).statusCode !== 200)
      throw new Error('Recording notes model did not accept the request');
    return new Response(payload.subarray(boundary + HTTP_METADATA_SEPARATOR.length));
  };
}
