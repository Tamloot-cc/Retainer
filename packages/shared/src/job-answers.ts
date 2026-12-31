import { z } from 'zod';
export const reviewAnswerOptionSchema = z.string().trim().min(1).max(500);
