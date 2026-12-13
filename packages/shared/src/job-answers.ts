import { z } from 'zod';
export const reviewAnswerOptionSchema = z.string().trim().min(1).max(500);
export const jobAnswerSchema = z
  .strictObject({
    text: z.string().trim().max(2000).default(''),
    option: reviewAnswerOptionSchema.optional(),
  })
  .refine(({ text, option }) => !!(text || option), 'enter an answer or choose an option');
