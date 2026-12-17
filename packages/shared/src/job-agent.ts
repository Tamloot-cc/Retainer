import { z } from 'zod';
import { type AgentOutputSchema, agentOutputSchemaSchema, answerProblem } from './agent-tasks.js';
import { JOB_RUNTIME_LIMITS, jobIntentSchema, jobReportSchema } from './job-runtime.js';

export const jobAgentRequestSchema = z.strictObject({
  instructions: z.string().min(1).max(JOB_RUNTIME_LIMITS.playbookChars),
  input: z.json().optional(),
  includeRunContext: z.boolean().optional(),
  output: agentOutputSchemaSchema.optional(),
  slots: z.array(jobIntentSchema).max(50).optional(),
});
export type JobAgentRequest = z.infer<typeof jobAgentRequestSchema>;

/** The agent provider uses a JSON Schema subset. The runtime validates the tagged ending after it returns. */
export function jobAgentAnswerSchema(output?: AgentOutputSchema): AgentOutputSchema {
  return {
    type: 'object',
    required: ['ending', 'notesJson', 'log', 'changed', ...(output ? ['output'] : [])],
    properties: {
      ending: {
        type: 'object',
        required: ['kind'],
        properties: {
          kind: { type: 'string', enum: ['wait', 'ask', 'finish'] },
          outcome: { type: 'string', description: 'Required for finish.' },
          question: { type: 'string', description: 'Required for ask.' },
          options: { type: 'array', items: { type: 'string' }, maxItems: 20 },
          next: {
            type: 'object',
            required: ['reason'],
            description: 'For wait or ask only. Give either at or delayMs.',
            properties: {
              reason: { type: 'string' },
              at: { type: 'string', description: 'The next look as RFC 3339.' },
              delayMs: { type: 'integer', description: 'Milliseconds until the next look.' },
            },
          },
        },
      },
      notesJson: {
        type: 'string',
        description: 'A JSON object as text, for the next run. Use {} for no notes.',
      },
      log: { type: 'string', description: 'One line that states what happened.' },
      changed: { type: 'boolean' },
      ...(output ? { output } : {}),
    },
  };
}

const agentAnswer = z.strictObject({
  ending: z.unknown(),
  notesJson: z.string().max(32_768),
  log: z.string(),
  changed: z.boolean(),
  output: z.json().optional(),
});

export function parseJobAgentAnswer(raw: unknown, output?: AgentOutputSchema) {
  const answer = agentAnswer.parse(raw);
  const report = jobReportSchema.parse({
    ending: answer.ending,
    notes: JSON.parse(answer.notesJson),
    log: answer.log,
    changed: answer.changed,
  });
  if (!output) {
    if (answer.output !== undefined) throw new Error('the plan did not declare an agent output');
    return report;
  }
  if (answer.output === undefined || answerProblem(output, answer.output))
    throw new Error('the agent answer does not match the plan output schema');
  return { ...report, output: answer.output };
}
