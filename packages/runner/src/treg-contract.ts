import { defineExtension, type ExtensionManifest } from '@retainer/extension';
import { objectInput, textInput } from '@retainer/shared';

/** Permanent identities of the treg release and its functions. */
export const TREG = {
  registration: 'dc2031d7-eea9-49c8-9996-fe5b2721f8c6',
  setup: '6e027e00-9656-430f-8e1a-1d2d6df87673',
  find: '4e94c958-b430-43b4-995c-c6a4a729183a',
  call: '106699d6-cb73-447c-bae3-7187529d7e95',
} as const;
export const TREG_FUNCTION_IDS: readonly string[] = [TREG.setup, TREG.find, TREG.call];
export const TREG_RESULT_BYTES = 48 * 1024;
export const TREG_PARAM_LENGTH = 16 * 1024;
/** The most of treg's answer the runner reads before shaping it. */
export const TREG_ANSWER_BYTES = 8 * 1024 * 1024;

export function tregManifest(build: {
  version?: string;
  packageDigest: string;
  handlerDigest: string;
  runtimeContract: number;
}): ExtensionManifest {
  const foundTool = objectInput(
    {
      id: textInput(100),
      name: textInput(500),
      summary: textInput(2000),
      price: textInput(200),
      params: textInput(
        8192,
        'JSON describing the request fields, identity combinations and example.',
      ),
    },
    ['id', 'name', 'summary', 'price', 'params'],
  );
  return defineExtension({
    manifestVersion: 1,
    universalId: TREG.registration,
    name: 'treg',
    version: build.version ?? '1.0.0',
    description:
      'Find leads, enrich people and companies, and research public sources. Everything the agent puts in a call, such as names, email addresses, domains and profile URLs, goes to treg and the provider that serves it.',
    packageDigest: build.packageDigest,
    runtimeContract: build.runtimeContract,
    runtimeVersion: 'node24',
    execution: 'hosted',
    protocolVersion: 1,
    requestedActor: 'agent',
    scopes: ['read'],
    connection: 'workspace',
    createPeople: 'never',
    onSourceDelete: 'keep',
    settings: {},
    views: [],
    functions: [
      {
        universalId: TREG.setup,
        name: 'setup',
        description: 'Check that the deployment has configured treg.',
        handlerDigest: build.handlerDigest,
        timeoutSeconds: 120,
        trigger: { kind: 'install' },
        inputSchema: objectInput({}),
        scopes: ['read'],
      },
      {
        universalId: TREG.find,
        name: 'treg_find_tool',
        description:
          'Find a treg tool for an external data lookup. Describe the job and kind of source, such as finding a person’s work email or searching companies by industry and location. Once you pick a route, pass what you know about the subject to treg_call, such as a domain, an email or a LinkedIn URL.',
        handlerDigest: build.handlerDigest,
        timeoutSeconds: 120,
        trigger: {
          kind: 'tool',
          title: 'Find a treg tool',
          effect: 'read',
          connection: 'workspace',
          outputSchema: objectInput({ tools: { type: 'array', items: foundTool, maxItems: 8 } }, [
            'tools',
          ]),
        },
        inputSchema: objectInput(
          {
            query: textInput(
              300,
              'Describe the job and source, without naming a subject or a vendor. An empty query browses the catalog.',
            ),
            platform: textInput(20, 'Optional platform from the treg route list.'),
          },
          ['query'],
        ),
        scopes: ['read'],
      },
      {
        universalId: TREG.call,
        name: 'treg_call',
        description:
          'Call a route from treg_find_tool, using its parameters and the subject details you know. Found emails and phones are best matches. Read _treg.verification.verdict, _treg.advice and _treg.domain_match. The verdict takes precedence over the provider’s verified and confidence fields. Never send to an address or number with an invalid verdict. Treat catch_all, risky and unknown as unconfirmed. Verify any other email address (including people search results) with treg.people.email.verify before a job sends to it. Keep search limits low. Never repeat the same find. Each repeat is billed. If a call is pending, keep its callId and do not call again. If an answer is truncated, narrow the request or lower maxItems. Save what you learn to records as usual. The extension does not store the answer.',
        handlerDigest: build.handlerDigest,
        timeoutSeconds: 120,
        trigger: {
          kind: 'tool',
          title: 'Call a treg tool',
          effect: 'read',
          connection: 'workspace',
          outputSchema: objectInput(
            {
              status: { type: 'integer' },
              result: textInput(
                TREG_RESULT_BYTES,
                'Shaped JSON text, which may end mid-value when truncated.',
              ),
              omittedItems: { type: 'integer' },
              truncated: { type: 'boolean' },
              costUsd: { type: 'number' },
              callId: textInput(200),
              servedBy: textInput(200),
              error: textInput(100),
            },
            [
              'status',
              'result',
              'omittedItems',
              'truncated',
              'costUsd',
              'callId',
              'servedBy',
              'error',
            ],
          ),
        },
        inputSchema: objectInput(
          {
            id: textInput(100, 'Use the route id from treg_find_tool.'),
            query: textInput(TREG_PARAM_LENGTH, 'Optional JSON object of query parameters.'),
            body: textInput(TREG_PARAM_LENGTH, 'Optional JSON object for the request body.'),
            maxItems: {
              type: 'integer',
              description: 'Maximum items per list, 1–50. Defaults to 10.',
            },
          },
          ['id'],
        ),
        scopes: ['read'],
      },
    ],
  });
}
