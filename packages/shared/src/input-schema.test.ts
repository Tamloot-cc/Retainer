import { describe, expect, it } from 'vitest';
import { checkInputSchema, INPUT_SCHEMA_RULES, inputSchema } from './input-schema.js';

describe('the input schema rules agents read', () => {
  it('accepts every keyword they allow', () => {
    const schema = inputSchema.parse({
      type: 'object',
      description: 'Every keyword',
      properties: {
        text: { type: 'string', maxLength: 10, nullable: true },
        list: { type: 'array', items: { type: 'integer' }, maxItems: 3 },
      },
      required: ['text'],
      additionalProperties: false,
    });
    expect(() => checkInputSchema(schema)).not.toThrow();
    for (const keyword of [...Object.keys(schema), 'nullable', 'maxLength', 'items', 'maxItems'])
      expect(INPUT_SCHEMA_RULES).toContain(keyword);
  });

  it.each([
    { minLength: 1 },
    { enum: ['a'] },
    { pattern: 'a' },
    { minimum: 1 },
    { format: 'date' },
    { default: 'a' },
  ])('refuses %o, which they name as refused', (keyword) => {
    expect(inputSchema.safeParse({ type: 'string', ...keyword }).success).toBe(false);
    expect(INPUT_SCHEMA_RULES).toContain(Object.keys(keyword)[0]);
  });
});
