import { z } from 'zod';

const inputPropertyName = z.string().regex(/^[a-z][a-zA-Z0-9-]{0,99}$/);

// A deliberately small JSON Schema subset. No refs, arbitrary keywords or executable defaults.
export type InputSchema = {
  type: 'object' | 'string' | 'number' | 'integer' | 'boolean' | 'array' | 'null';
  description?: string;
  nullable?: true;
  properties?: Record<string, InputSchema>;
  required?: string[];
  additionalProperties?: false;
  items?: InputSchema;
  maxLength?: number;
  maxItems?: number;
};
export const inputSchema: z.ZodType<InputSchema> = z.lazy(() =>
  z.strictObject({
    type: z.enum(['object', 'string', 'number', 'integer', 'boolean', 'array', 'null']),
    description: z.string().max(2000).optional(),
    nullable: z.literal(true).optional(),
    properties: z.record(inputPropertyName, inputSchema).optional(),
    required: z.array(inputPropertyName).max(100).optional(),
    additionalProperties: z.literal(false).optional(),
    items: inputSchema.optional(),
    maxLength: z.number().int().min(1).max(65536).optional(),
    maxItems: z.number().int().min(1).max(1000).optional(),
  }),
);

export function checkInputSchema(schema: InputSchema, depth = 0): void {
  if (depth > 20) throw new Error('unsupported_manifest: maximum nesting is 20');
  if (
    schema.type !== 'object' &&
    (schema.properties || schema.required || schema.additionalProperties !== undefined)
  )
    throw new Error('unsupported_manifest: object keywords require object type');
  if (schema.type === 'object') {
    if (schema.additionalProperties !== false)
      throw new Error('unsupported_manifest: object inputs must reject additional properties');
    if (
      new Set(schema.required).size !== (schema.required?.length ?? 0) ||
      schema.required?.some((key) => !Object.hasOwn(schema.properties ?? {}, key))
    )
      throw new Error('unsupported_manifest: required properties must exist and be unique');
    for (const property of Object.values(schema.properties ?? {}))
      checkInputSchema(property, depth + 1);
  }
  if (schema.type === 'array') {
    if (!schema.items || !schema.maxItems)
      throw new Error('unsupported_manifest: arrays need bounded items');
    checkInputSchema(schema.items, depth + 1);
  } else if (schema.items || schema.maxItems !== undefined) {
    throw new Error('unsupported_manifest: array keywords require array type');
  }
  if (schema.maxLength !== undefined && schema.type !== 'string')
    throw new Error('unsupported_manifest: maxLength requires string type');
}

/** A string input of at most `maxLength` characters, for building manifest schemas. */
export const textInput = (maxLength: number, description?: string): InputSchema => ({
  type: 'string',
  maxLength,
  ...(description ? { description } : {}),
});

/** An object input that rejects unknown properties, for building manifest schemas. */
export const objectInput = (
  properties: Record<string, InputSchema>,
  required: string[] = [],
): InputSchema => ({ type: 'object', additionalProperties: false, properties, required });
