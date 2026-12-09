import { inputSchema, type JobSdkDescription, jobSdkDescriptionSchema } from '@retainer/shared';
import type { Sql } from '../db/client.js';
import { inWorkspace, lockSchemaShared } from '../db/tx.js';
import { AppError } from '../errors.js';
import type { RuntimeCatalog } from '../extension-runtime/availability.js';
import { installedTools } from '../extensions/tools.js';
import { requestHash } from '../idempotency.js';
import type { JobVersion } from '../job-runtime/types.js';
import { describeObjects } from '../routines/capabilities.js';
import { getSchema } from '../schema/compiled.js';
import { supportsJobTool } from './gmail-actions.js';

export function jobSdkDescription(
  sql: Sql,
  workspace: string,
  version: JobVersion,
  catalog: RuntimeCatalog,
  available: { model: boolean; agent: boolean },
) {
  return inWorkspace(sql, workspace, async (tx): Promise<JobSdkDescription> => {
    await lockSchemaShared(tx, workspace);
    const schema = await getSchema(tx, workspace);
    const grant = version.grant_ceiling;
    const agent = Object.values(version.intent_steps).some(
      ({ operation }) => operation === 'agent.turn',
    );
    if (agent && (!grant.model || !available.agent))
      throw new AppError(
        422,
        'job_agent_unavailable',
        'the workspace agent is unavailable for this plan',
      );
    const declared = await installedTools(tx, catalog);
    const tools = grant.tools.map((entry) => {
      if (!supportsJobTool(entry.operation, entry.registrationId))
        throw new AppError(422, 'job_tool_unavailable', `Jobs cannot call ${entry.operation}`);
      const tool = declared.find(
        (candidate) =>
          candidate.name === entry.operation &&
          candidate.status !== 'conflict' &&
          candidate.registrationId === entry.registrationId &&
          candidate.functionId === entry.functionId &&
          candidate.effect === entry.effectClass &&
          candidate.connection === entry.connection &&
          candidate.model === entry.model &&
          requestHash(candidate.inputSchema) === entry.inputDigest &&
          requestHash(candidate.outputSchema) === entry.outputDigest,
      );
      if (!tool)
        throw new AppError(
          422,
          'job_tool_changed',
          `the approved contract for ${entry.operation} is unavailable`,
        );
      return { name: tool.name, input: tool.inputSchema, output: tool.outputSchema };
    });
    const objects = describeObjects(schema).flatMap((object) => {
      const id = schema.objectsByName.get(object.name)?.id;
      const operations = grant.records
        .filter(({ objectTypeId }) => objectTypeId === id)
        .map(({ operation }) => operation);
      if (!operations.length) return [];
      return [
        {
          schema: object,
          get: operations.includes('records.get'),
          query: operations.includes('records.query'),
          upsert: !object.isEvent && operations.includes('records.upsert'),
          patch: !object.isEvent && operations.includes('records.patch'),
        },
      ];
    });
    return jobSdkDescriptionSchema.parse({
      objects,
      tools,
      input: inputSchema.parse(version.input_schema),
      model: grant.model && available.model,
      agent,
    });
  });
}
