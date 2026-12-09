// The models module of the audit fixture: synthetic schemas, tables prefixed as audit.ts sets PROJECT and STAGE.
import {z} from 'zod';
import {model, setDefaults} from '../../../src/index.js';

setDefaults({prefix: `${process.env.PROJECT}-${process.env.STAGE}-`});

// A check that throws on a value out of range, as a timestamp check can.
const timestamp = z.number().refine((v) => {
  if (v > 4_102_444_800) throw new RangeError(`SECRET-MESSAGE ${v}`);
  return true;
});

export const Records = model(
  'records',
  z.object({
    id: z.string(),
    status: z.enum(['SECRET-OPEN', 'SECRET-CLOSED']),
    meta: z.record(z.string(), z.object({n: z.number()})).optional(),
    amount: z.number().optional(),
    ts: timestamp.optional(),
    name: z.string().trim().optional(),
    choice: z.union([z.string(), z.number()]).optional(),
    info: z.object({city: z.string().optional()}).optional(),
    // A check that answers asynchronously, and rejects.
    code: z
      .string()
      .refine(async (v) => {
        throw new Error(`SECRET-ASYNC ${v}`);
      })
      .optional()
  }),
  {hashKey: 'id'}
);
export const Big = model('big', z.object({id: z.number(), blob: z.string()}), {hashKey: 'id'});
