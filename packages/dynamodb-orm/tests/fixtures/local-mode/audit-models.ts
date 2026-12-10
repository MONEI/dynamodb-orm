// The models module of the audit fixture: synthetic schemas, tables prefixed as audit.ts sets PROJECT and STAGE.
import {z} from 'zod';
import {model, setDefaults} from '../../../src/index.js';

setDefaults({prefix: `${process.env.PROJECT}-${process.env.STAGE}-`});
// Codebase output at load, which the audit must swallow.
console.log('SECRET-AT-LOAD');
process.stdout.write('SECRET-AT-LOAD\n');
// A logger that builds its own console at load, as the AWS Lambda Powertools logger does.
new console.Console({stdout: process.stdout, stderr: process.stderr}).log('SECRET-AT-LOAD');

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
    choice: z
      .union([
        z.string().refine((v) => {
          if (v === 'SECRET-THROW') throw new RangeError(`SECRET-MESSAGE ${v}`);
          return true;
        }),
        z.number()
      ])
      .optional(),
    info: z.object({city: z.string().optional()}).optional(),
    // A check that answers asynchronously, and rejects.
    code: z
      .string()
      .refine(async (v) => {
        throw new Error(`SECRET-ASYNC ${v}`);
      })
      .optional(),
    list: z.array(z.object({n: z.number()})).optional(),
    shape: z
      .union([
        z.object({kind: z.literal('a'), n: z.number()}),
        z.object({kind: z.literal('b'), s: z.string()})
      ])
      .optional()
  }),
  {hashKey: 'id'}
);
export const Big = model('big', z.object({id: z.number(), blob: z.string()}), {hashKey: 'id'});

export const Extra = model(
  'extra',
  z
    .object({
      id: z.string(),
      total: z.number().default(0),
      label: z.string().optional(),
      // Codebase output with the row value, at each parse.
      note: z
        .string()
        .transform((v) => {
          console.log(v);
          process.stdout.write(`${v}\n`);
          return v;
        })
        .optional(),
      // An error whose name is the row value.
      tag: z
        .string()
        .refine((v) => {
          throw Object.assign(new Error(v), {name: v.replaceAll('-', '')});
        })
        .optional(),
      flag: z.string().optional()
    })
    .superRefine((v) => {
      if (v.flag) throw new SyntaxError(v.flag);
    })
    .transform((v) => (v.label === undefined ? v : {...v, label: v.label.toUpperCase()})),
  {hashKey: 'id'}
);
// A read that throws an error of no MarshallError cause.
const fromStored = Extra.fromStored;
Extra.fromStored = (raw) => {
  if (raw.secretExplode) throw new TypeError(`SECRET-READ ${raw.secretExplode.S}`);
  return fromStored(raw);
};
