// Synthetic schemas of the local-mode fixture. `FIXTURE_INJECT` makes this lib's side differ in one step.
import type {DynamoDBClient} from '@aws-sdk/client-dynamodb';
import {z} from 'zod';
import {model, setDefaults} from '../../../src/index.js';

setDefaults({prefix: `${process.env.PROJECT}-${process.env.STAGE}-`});
export const inject = process.env.FIXTURE_INJECT;

export const notesSchema = z.object({
  id: z.string(),
  title: z.string().optional(),
  count: z.number().optional(),
  tags: z.set(z.string()).optional(),
  owner: z.string().optional()
});
export const notesOptions = {hashKey: 'id', indexes: {owner: {name: 'byOwner'}}} as const;

const docsSchema = (kinds: [string, ...string[]]) =>
  z.object({
    id: z.string(),
    title: z.string(),
    code: z.string().toLowerCase().optional(),
    meta: z.object({color: z.string().optional(), size: z.number().optional()}).optional(),
    kind: z.enum(kinds).optional(),
    big: z.bigint().optional(),
    bins: z.set(z.instanceof(Uint8Array)).optional(),
    lines: z.array(z.object({codes: z.set(z.string()).optional()})).optional()
  });

/** The docs model with the consumer's own method, as each side's model factory builds it. */
export const docsModel = (kinds: [string, ...string[]], renamed: string, client?: DynamoDBClient) =>
  model('docs', docsSchema(kinds), {hashKey: 'id', ...(client && {client})}).extend({
    rename(key: {id: string}) {
      return this.update(key, {title: renamed});
    }
  });

export const emptyModel = () =>
  model('empty', z.object({id: z.string(), at: z.date().optional()}), {hashKey: 'id'});

/** Wraps a model's method; `wrap` gets the original. */
export function replace<M extends object>(
  m: M,
  name: string,
  wrap: (original: (...args: any[]) => Promise<unknown>) => (...args: any[]) => unknown
): void {
  const original = (m as any)[name].bind(m);
  Object.assign(m, {[name]: wrap(original)});
}
